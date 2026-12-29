// HQ のタスクの一覧（保管先の tasks/）とハンドオフを読み、子の状態と合わせて進捗を組み立てる。
// 一覧の形は claude-skills の hq スキル（scripts/tasks.py）が決めている。形を変えるときは、両方を直す。
// 台帳に書いてあるのは計画と段階だけで、作業中・待機中・停止は、ここで Orca の状態から決める。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { clip, frontmatter } from './ledger'
import { countOf, isAsk, isUrgent, type Item, type Progress, type State, type Task } from './protocol'

/** 子の作業ツリーの状態。gone はフォルダが無い、unknown は Orca に尋ねても分からない */
export type ChildStatus = 'permission' | 'working' | 'done' | 'active' | 'inactive' | 'gone' | 'unknown'

const HOUR = 3600_000
/** 記録がこれより古ければ、画面で知らせる */
const OLD_MS = 2 * HOUR
const TITLE = 200
/** 入れ子はここまで開く。これより深いものは、この段に平らに並べる */
const DEPTH = 6
/** 進捗全体の上限（バイト）。Orca がパネルへ一度に渡せるのは 256 KiB まで */
const TOTAL = 200_000
/** まとまりの数の上限。これより多いと、見出しだけで Orca がパネルを描ける部品の数を超える */
const GROUPS = 60

/** ハンドオフ 1 件。子の作業の単位 */
type Handoff = { sid: string; title: string; worktree?: string; started: boolean }

/** 台帳のタスク 1 件 */
type Entry = { id: string; title: string; parent: string; state: string; sessions: string[]; ended: string[]; steps: string[]; step: string; stepped: number }

function list(folder: string): string[] {
  try {
    return readdirSync(folder)
  } catch {
    return []
  }
}

/** 読めない 1 件のために、ほかの表示を止めない */
function fieldsOf(path: string): Record<string, string> | null {
  try {
    return frontmatter(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function readSteps(json: string | undefined): string[] {
  try {
    const value: unknown = JSON.parse(json ?? '[]')
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string' && x !== '').slice(0, 20).map((x) => clip(x, 60)) : []
  } catch {
    return []
  }
}

const words = (value: string | undefined) => (value ?? '').split(/\s+/).filter(Boolean)

/** 保管先の全台帳のタスクを、番号の順に読む。同じ番号は初めの 1 件だけを使う */
function readEntries(store: string): Map<string, Entry> {
  const out: Entry[] = []
  const root = join(store, 'tasks')
  for (const book of list(root)) {
    for (const file of list(join(root, book))) {
      const id = /^(T\d+)\.md$/.exec(file)?.[1]
      const f = id ? fieldsOf(join(root, book, file)) : null
      if (!id || !f?.title) continue
      out.push({
        id,
        title: clip(f.title, TITLE),
        parent: f.parent ?? '',
        state: f.state ?? 'open',
        sessions: words(f.sessions),
        ended: words(f.ended),
        steps: readSteps(f.steps),
        step: clip(f.step ?? '', 60),
        stepped: Number(f.stepped) * 1000 || 0
      })
    }
  }
  out.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))
  const map = new Map<string, Entry>()
  for (const e of out) if (!map.has(e.id)) map.set(e.id, e)
  return map
}

/** 保管先の直下のハンドオフ。S番号の無いファイルは、ハンドオフではない覚え書きとみなす */
function readHandoffs(store: string): Map<string, Handoff> {
  const map = new Map<string, Handoff>()
  for (const file of list(store)) {
    const f = file.endsWith('.md') ? fieldsOf(join(store, file)) : null
    if (!f || !/^S\d+$/.test(f.sid ?? '')) continue
    const title = (f.title ?? '').replace(new RegExp(`^${f.sid}\\s+`), '') || f.sid
    map.set(f.sid, { sid: f.sid, title: clip(title, TITLE), started: Boolean(f.worktree || f.session), ...(f.worktree ? { worktree: f.worktree } : {}) })
  }
  return map
}

/** HQ が台帳かタスクの一覧へ最後に書いた時刻 */
function lastWrite(store: string): number | null {
  let last = 0
  for (const kind of ['ledger', 'tasks']) {
    for (const book of list(join(store, kind))) {
      for (const file of list(join(store, kind, book))) {
        if (!file.endsWith('.md')) continue
        try {
          last = Math.max(last, statSync(join(store, kind, book, file)).mtimeMs)
        } catch {
          // 読む間に消えたもの
        }
      }
    }
  }
  return last ? Math.round(last) : null
}

/** 人が答えるまで先へ進まない項目。いつでもよい依頼と、ただの報告は入れない */
const blocks = (item: Item) => (isAsk(item) ? item.priority !== 'anytime' : item.waiting)

/**
 * 担当する子と依頼から、状態を決める。上から順に当てはめる。
 * 1. 子の画面が承認を待っている  2. 答えを待つ依頼があり、動いている子がいない  3. 止まった子がいる
 * 4. 動いている子がいる  5. 待っている子がいる  6. 状態が分からない  7. まだ始まっていない
 */
function decide(kids: ChildStatus[], asks: Item[], ended: boolean): { state: State; note?: string } {
  const has = (...found: ChildStatus[]) => kids.some((k) => found.includes(k))
  if (has('permission')) return { state: 'you', note: '子の画面で承認待ち' }
  if (asks.some(blocks) && !has('working')) return { state: 'you' }
  if (has('gone')) return { state: 'stopped', note: '作業ツリーなし' }
  if (has('inactive')) return { state: 'stopped' }
  if (ended) return { state: 'stopped', note: '担当の子がいない' }
  if (has('working')) return { state: 'working' }
  if (has('done', 'active')) return { state: 'idle' }
  if (has('unknown')) return { state: 'unknown' }
  return { state: 'todo' }
}

/**
 * 保管先 1 つぶんの進捗を組み立てる。items は未解決の項目、answered は人がもう答えたか隠した項目、
 * statusOf は作業ツリーのパスから子の状態を引く関数
 */
export function readProgress(store: string, items: Item[], answered: (item: Item) => boolean, statusOf: (worktree: string) => ChildStatus, now = Date.now()): Omit<Progress, 'path' | 'project'> {
  const entries = readEntries(store)
  const handoffs = readHandoffs(store)
  const open = items.filter((i) => (isAsk(i) || i.waiting) && !answered(i))
  const status = (sid: string): ChildStatus[] => {
    const h = handoffs.get(sid)
    if (!h?.started) return []
    return [h.worktree ? (existsSync(h.worktree) ? statusOf(h.worktree) : 'gone') : 'unknown']
  }

  /** 親が無いものと、親をたどると自分へ戻るものは、いちばん上に置く */
  const parentOf = (e: Entry): string => {
    const seen = new Set<string>()
    for (let at = entries.get(e.parent); at && !seen.has(at.id); at = entries.get(at.parent)) {
      if (at.id === e.id) return ''
      seen.add(at.id)
    }
    return entries.has(e.parent) ? e.parent : ''
  }
  const below = new Map<string, Entry[]>()
  for (const e of entries.values()) {
    const parent = parentOf(e)
    below.set(parent, [...(below.get(parent) ?? []), e])
  }

  const leaf = (e: Entry, steps: string[]): Task => {
    const base = { id: e.id, title: e.title }
    if (e.state === 'done') return { ...base, state: 'done' }
    const mine = open.filter((i) => (i.task ? i.task === e.id : e.sessions.includes(i.sid)))
    const live = e.sessions.filter((sid) => !e.ended.includes(sid))
    // 段階まで進んだのに、担当のハンドオフがもう無い
    const lost = e.sessions.length > 0 && live.every((sid) => !handoffs.has(sid)) && (live.length === 0 || e.step !== '')
    const { state, note } = decide(live.flatMap(status), mine, lost)
    const at = steps.indexOf(e.step)
    const old = e.stepped && now - e.stepped > OLD_MS ? Math.floor((now - e.stepped) / HOUR) : 0
    const ask = mine.find(blocks) ?? mine[0]
    return {
      ...base,
      state,
      ...(note ? { note } : {}),
      ...(ask ? { ask: ask.id } : {}),
      ...(state !== 'todo' && steps.length > 0 ? { steps } : {}),
      ...(at >= 0 ? { step: at } : e.step ? { doing: e.step } : {}),
      ...(old && e.step ? { age: old } : {})
    }
  }
  const build = (parent: string, inherited: string[], depth: number): Task[] =>
    (below.get(parent) ?? []).flatMap((e): Task[] => {
      if (e.state === 'drop') return []
      const steps = e.steps.length > 0 ? e.steps : inherited
      if (!below.has(e.id)) return [leaf(e, steps)]
      const children = build(e.id, steps, depth + 1)
      if (children.length === 0) return []
      return depth >= DEPTH ? children : [{ id: e.id, title: e.title, state: 'todo', children }]
    })
  const groups = build('', [], 1)

  // どのタスクにも結び付いていない、動き始めた子。取り消したタスクの子も、まだ動いているのでここに出す
  const dropped = (e: Entry): boolean => {
    for (let at: Entry | undefined = e, n = 0; at && n <= entries.size; at = entries.get(parentOf(at)), n++) if (at.state === 'drop') return true
    return false
  }
  const shown = [...entries.values()].filter((e) => !dropped(e))
  const linked = new Set(shown.flatMap((e) => e.sessions))
  const ids = new Set(shown.map((e) => e.id))
  const loose = [...handoffs.values()]
    .filter((h) => h.started && !linked.has(h.sid))
    .map((h): Task => {
      const mine = open.filter((i) => i.sid === h.sid && !(i.task && ids.has(i.task)))
      const { state, note } = decide(status(h.sid), mine, false)
      const ask = mine.find(blocks) ?? mine[0]
      return { id: h.sid, title: h.title, state, ...(note ? { note } : {}), ...(ask ? { ask: ask.id } : {}) }
    })

  const at = lastWrite(store)
  const all = [...groups, ...loose]
  const unfinished = countOf(all) > countOf(all, 'done')
  return { groups, loose, at, stale: unfinished && at !== null && now - at > OLD_MS }
}

/** 名前を省いて件数だけにする順。人が見て動く必要の小さいものから省く */
const CUT: State[] = ['done', 'todo', 'idle', 'unknown', 'working', 'stopped', 'you']

/** state のタスクを、件数だけの more に置き換える */
function cut(tasks: Task[], state: State): { kept: Task[]; gone: number } {
  let gone = 0
  const kept = tasks.flatMap((t): Task[] => {
    if (!t.children) {
      if (t.state !== state || t.more) return [t]
      gone++
      return []
    }
    const inside = cut(t.children, state)
    return [{ ...t, children: inside.kept, ...(inside.gone > 0 ? { more: { ...t.more, [state]: (t.more?.[state] ?? 0) + inside.gone } } : {}) }]
  })
  return { kept, gone }
}

const groupsIn = (tasks: Task[]): number => tasks.reduce((n, t) => n + (t.children ? 1 + groupsIn(t.children) : 0), 0)

/** 進捗を、Orca がパネルへ渡せて、パネルが描ける大きさに収める。件数は変えない */
export function fitProgress(all: Progress[], total = TOTAL): Progress[] {
  const small = (value: Progress[]) => Buffer.byteLength(JSON.stringify(value)) <= total
  if (all.reduce((n, p) => n + groupsIn(p.groups), 0) > GROUPS) return flatten(all)
  let now = all
  for (const state of CUT) {
    if (small(now)) return now
    now = now.map((p) => {
      const part = (tasks: Task[], id: string): Task[] => {
        const { kept, gone } = cut(tasks, state)
        if (gone === 0) return kept
        // いちばん上にあったものの件数は、名前の無いまとまり 1 つに集める
        const rest = kept.find((t) => t.id === id)
        const more = { ...rest?.more, [state]: gone }
        return [...kept.filter((t) => t !== rest), { id, title: 'そのほか', state: 'todo', children: [], more }]
      }
      return { ...p, groups: part(p.groups, 'rest'), loose: part(p.loose, 'rest-loose') }
    })
  }
  return small(now) ? now : flatten(now)
}

/** プロジェクトごとの件数だけを残す。まとまりの見出しだけでも大きいときに使う */
function flatten(all: Progress[]): Progress[] {
  const flat = (tasks: Task[], id: string): Task[] => {
    if (tasks.length === 0) return []
    const more = Object.fromEntries(CUT.map((s) => [s, countOf(tasks, s)] as const).filter(([, n]) => n > 0))
    return [{ id, title: 'すべてのタスク', state: 'todo', children: [], more }]
  }
  return all.map((p) => ({ ...p, groups: flat(p.groups, 'rest'), loose: flat(p.loose, 'rest-loose') }))
}
