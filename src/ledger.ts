// HQ の台帳を読む。台帳の形は claude-skills の hq スキル（scripts/ledger.sh）が決めている。
// 形を変えるときは、あちらとこちらの両方を直す。
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isUrgent, pickedIn, type Action, type Item, type Picks, type Priority, type Question, type Reply } from './protocol'

/** パネルに出す種類。cleanup（VS Code で人がセッションを閉じるもの）は Orca では使わないので出さない */
const KINDS = new Set(['U', 'merge', 'close', 'R'])

/** 人への依頼か。R（報告）でなければ依頼 */
export function isAsk(item: Item): boolean {
  return item.kind !== 'R'
}

/** frontmatter（先頭の --- から次の --- まで）の「キー: 値」を読む */
export function frontmatter(text: string): Record<string, string> {
  const lines = text.split('\n')
  const out: Record<string, string> = {}
  if (lines[0]?.trim() !== '---') return out
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') break
    const at = line.indexOf(': ')
    if (at > 0) out[line.slice(0, at)] = line.slice(at + 2)
  }
  return out
}

/** 優先度の順。前からある台帳の、優先度の無い依頼は「早めに」と「いつでも」の間に置く */
const ORDER: (Priority | undefined)[] = ['urgent', 'soon', undefined, 'anytime']

/**
 * 画面に出す文の長さの上限。Orca は、長すぎる文を含む画面をまるごと描かない。
 * 見出し・理由・選択肢は ledger.sh が先に断る長さで、手で書かれた台帳でも一覧が消えないようにする
 */
const LINE = 250
const DETAIL = 4000
/** コマンドの上限（バイト）。人が写して打つので、途中で切らずにまるごと省く */
const COMMAND = 12_000
/** 報告の詳細とコマンドの合計の上限（バイト）。Orca がパネルへ一度に渡せるのは 256 KiB まで */
const TOTAL = 150_000
const OMITTED = '報告が多いため、ここでは詳細を省いています。'

function clip(text: string, max: number): string {
  const chars = [...text]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text
}

/** http と https の URL だけを通す */
export function webUrl(value: string | undefined): string | undefined {
  return value && value.length <= 1000 ? httpUrl(value) : undefined
}

/** http か https の URL をそろえた形で返す。日本語を含む URL は、この形にすると長くなる */
export function httpUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined
  } catch {
    return undefined
  }
}

/** 選ぶ項目の JSON を読む。読めない項目は飛ばす */
export function readQuestions(json: string | undefined): Question[] {
  let value: unknown
  try {
    value = JSON.parse(json ?? '')
  } catch {
    return []
  }
  if (!Array.isArray(value)) return []
  const out: Question[] = []
  for (const q of value as Partial<Question>[]) {
    if (typeof q?.name !== 'string' || !Array.isArray(q.options)) continue
    const multiple = q.multiple === true
    const options = q.options
      .filter((o) => typeof o?.label === 'string' && o.label)
      .map((o) => ({
        label: clip(o.label, LINE),
        ...(typeof o.text === 'string' ? { text: clip(o.text, LINE) } : {}),
        ...(multiple && o.exclusive === true ? { exclusive: true } : {})
      }))
    if (options.length === 0) continue
    const recommend = options.find((o) => o.label === q.recommend)?.label
    out.push({ name: clip(q.name, LINE), ...(multiple ? { multiple } : {}), ...(recommend ? { recommend } : {}), options })
  }
  return out
}

/** frontmatter より後ろの本文。報告の詳細が入っている */
function bodyOf(text: string): string {
  const end = text.indexOf('\n---\n', 3)
  return end < 0 ? '' : text.slice(end + 5).trim()
}

/** ワークスペースのパスから、HQ の保管先を探す。無ければ null */
export function storeOf(workspacePath: string): string | null {
  const store = join(workspacePath, '.claude', 'handoff')
  if (!existsSync(join(store, 'ledger')) && !existsSync(join(store, '.hq_to'))) return null
  try {
    return realpathSync(store)
  } catch {
    return null
  }
}

/** HQ の宛先（orca_session_id:<ID>）。まだ書かれていなければ null */
export function readHq(store: string): string | null {
  try {
    const value = readFileSync(join(store, '.hq_to'), 'utf8').trim()
    return value || null
  } catch {
    return null
  }
}

/** 優先度の順、同じ優先度なら番号の順に並べる。U2 は U10 より前。止まっている子の報告は急ぎと同じ位置に置く */
function byPriority(a: Item, b: Item): number {
  const rank = (i: Item) => (isUrgent(i) ? 0 : ORDER.indexOf(i.priority))
  return rank(a) - rank(b) || a.id.localeCompare(b.id, 'en', { numeric: true })
}

/** 報告の詳細とコマンドの合計を、Orca がパネルへ渡せる大きさに収める。先頭の項目から順に残す */
export function fit(items: Item[], total = TOTAL): void {
  let left = total
  for (const item of items) {
    const size = Buffer.byteLength(item.command ?? '') + Buffer.byteLength(item.detail ?? '')
    if (size <= left) {
      left -= size
      continue
    }
    if (item.detail) item.detail = OMITTED
    if (item.command) {
      delete item.command
      item.longCommand = true
    }
  }
}

/** 保管先の全台帳から、未解決の項目を読む */
export function readItems(store: string): Item[] {
  const root = join(store, 'ledger')
  const items: Item[] = []
  let ledgers: string[] = []
  try {
    ledgers = readdirSync(root)
  } catch {
    return items
  }
  for (const ledger of ledgers) {
    let files: string[] = []
    try {
      files = readdirSync(join(root, ledger)).filter((f: string) => f.endsWith('.md'))
    } catch {
      continue
    }
    for (const file of files) {
      let text: string
      try {
        text = readFileSync(join(root, ledger, file), 'utf8')
      } catch {
        continue
      }
      const fields = frontmatter(text)
      if (fields.state === 'done' || !KINDS.has(fields.kind ?? '')) continue
      const item: Item = {
        id: fields.id ?? file.replace(/\.md$/, ''),
        kind: fields.kind ?? '',
        sid: fields.session ?? '-',
        title: clip(fields.title ?? '', LINE),
        host: fields.place === 'host',
        waiting: fields.state === 'wait'
      }
      // 無い欄は省く。値が undefined の欄があると、Orca がパネルへ渡すときに JSON にできず断る
      if (Buffer.byteLength(fields.command ?? '') > COMMAND) item.longCommand = true
      else if (fields.command) item.command = fields.command
      if (item.kind === 'U' && (fields.ask === 'approve' || fields.ask === 'choose')) item.ask = fields.ask
      if (item.ask === 'choose') item.questions = readQuestions(fields.questions)
      if (fields.priority && ORDER.includes(fields.priority as Priority)) item.priority = fields.priority as Priority
      if (fields.reason) item.reason = clip(fields.reason, LINE)
      if (fields.about) item.about = clip(fields.about, 1000)
      const url = webUrl(fields.url)
      if (url) item.url = url
      const detail = item.kind === 'R' ? bodyOf(text) : ''
      if (detail) item.detail = clip(detail, DETAIL)
      items.push(item)
    }
  }
  return items.sort(byPriority)
}

/** 選んだものを「試作 C・カード A と C・ページ名 未選択」の形にする */
function picksText(item: Item, picks?: Picks): string {
  return (item.questions ?? []).map((q) => `${q.name} ${pickedIn(picks, q.name).join(' と ') || '未選択'}`).join('・')
}

/** 答えとして足りないところ、または選択肢と合わないところ。無ければ null */
export function problem(item: Item, action: Action, reply: Reply = {}): string | null {
  const note = reply.note?.trim()
  if (action === 'fix' && !note) return '直してほしい所を書いてください'
  if (action === 'reply' && !note) return '返信を書いてください'
  if (action !== 'choose') return null
  const questions = item.questions ?? []
  for (const name of Object.keys(reply.picks ?? {})) {
    const q = questions.find((x) => x.name === name)
    const labels = pickedIn(reply.picks, name)
    const unknown = labels.find((label) => !q?.options.some((o) => o.label === label))
    if (unknown !== undefined) return `「${name} ${unknown}」は選択肢にありません。依頼が書き直された可能性があります`
    if (labels.length < 2) continue
    if (!q?.multiple) return `「${name}」で選べるのは 1 つだけです。依頼が書き直された可能性があります`
    const alone = q.options.find((o) => o.exclusive && labels.includes(o.label))
    if (alone) return `「${name}」の「${alone.label}」は、ほかの選択肢と一緒に選べません`
  }
  const all = questions.length > 0 && questions.every((q) => pickedIn(reply.picks, q.name).length > 0)
  return all || note ? null : 'すべての項目を選ぶか、自由記述を書いてください'
}

/** 答えの短い形。パネルの「送信済み」にも出す */
export function summary(item: Item, action: Action, reply: Reply = {}): string {
  const note = reply.note?.trim() ? `自由記述: ${reply.note.trim()}` : ''
  switch (action) {
    case 'done':
      return '完了報告'
    case 'withdraw':
      return '取り下げ'
    case 'detail':
      return '詳細の問い合わせ'
    case 'ok':
      return 'OK'
    case 'fix':
      return `修正の依頼。${note}`
    case 'choose':
      return [picksText(item, reply.picks), note].filter(Boolean).join('。')
    case 'seen':
      return '確認済み'
    case 'reply':
      return `返信: ${reply.note?.trim() ?? ''}`
  }
}

/**
 * HQ のチャットへ送る文。どれも「<ID> <何をしたか>（Orca のパネルから）」で始める。
 * HQ はこれを、人がチャットに打った「U3 打った」「R3 について教えて」と同じに扱う。
 * 答えの書き方を知らない版の hq スキルでも、読めば何の答えか分かる文にする。
 */
export function notice(item: Item, action: Action, reply: Reply = {}): string {
  const about = `「${item.title}」（依頼元 ${item.sid}）`
  const from = `（Orca のパネルから）: ${about}`
  switch (action) {
    case 'done':
      return `${item.id} 完了報告${from}が済みました。人がパネルの「完了報告」を押しました。`
    case 'withdraw':
      return `${item.id} 取り下げ${from}は不要になりました。人がパネルの「取り下げ」を押しました。台帳から片付けてください。`
    case 'detail':
      return `${item.id} について教えて${from}。人がパネルの「HQ に詳細を聞く」を押しました。`
    case 'seen':
      return `${item.id} 確認済み${from}を読みました。人がパネルの「確認済み」を押しました。`
    case 'reply':
      return `${item.id} 返信（Orca のパネルから）: ${reply.note?.trim() ?? ''}\n${about}への返信です。`
    default:
      return `${item.id} 回答（Orca のパネルから）: ${summary(item, action, reply)}\n${about}への回答です。`
  }
}
