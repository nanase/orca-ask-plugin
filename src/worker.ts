// ワーカー。Orca に登録されたワークスペースから HQ の保管先を探し、台帳の未解決の項目を
// パネルとステータスバーへ出す。パネルでボタンが押されたら、HQ のチャットへ知らせる。
// ステータスバーの項目があるので、プラグインが有効な間はずっと動く。
import { execFile } from 'node:child_process'
import { existsSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { fit, httpUrl, notice, problem, readHq, readItems, storeOf, summary } from './ledger'
import { isAsk, type Progress, type Snapshot, type Store } from './protocol'
import { fitProgress, readProgress, type ChildStatus } from './tasks'

const POLL_MS = 10_000
/** タブの操作 1 回を待つ時間。パネルが待つ OPEN_MS より先に終わらせる */
const TAB_MS = 10_000
const SENT = 'sent'
const HIDDEN = 'hidden'
const ANSWERS = 'answers'
let timer: ReturnType<typeof setInterval> | undefined
let soon: ReturnType<typeof setTimeout> | undefined
let progressSoon: ReturnType<typeof setTimeout> | undefined
/** 保管先のパス → 台帳の書き込みの見張り */
const watchers = new Map<string, FSWatcher>()

/** orca の CLI。Orca が渡す環境変数を先に見て、無ければ macOS の既定の置き場、最後に PATH を見る */
function orcaCli(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND
  if (fromEnv) return fromEnv
  const mac = '/Applications/Orca.app/Contents/Resources/bin/orca'
  return existsSync(mac) ? mac : 'orca'
}

/** orca の CLI を呼び、答えの result を返す。シェルを通さないので、引数の中の記号は解釈されない */
function runOrca(args: string[], timeout = 30_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    execFile(orcaCli(), [...args, '--json'], { timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      let answer: { ok?: boolean; result?: Record<string, unknown>; error?: { message?: string } } | null = null
      try {
        answer = JSON.parse(stdout)
      } catch {
        // CLI を起動できないときなどは JSON が出ない
      }
      if (!error && answer?.ok) return resolve(answer.result ?? {})
      reject(new Error(answer?.error?.message || stderr.trim() || error?.message || stdout || 'orca の結果を読めません'))
    })
  })
}

/** HQ のチャットへ送る。宛先は orca_session_id:<ID> の形で受け、ID だけを渡す */
async function send(hq: string, text: string): Promise<void> {
  await runOrca(['agent', 'send', hq.replace(/^orca_session_id:/, ''), text])
}

/** URL を、ワークスペース id の Orca のタブで開く。同じ URL のタブがあれば、それを前に出す */
async function openTab(id: string, url: string): Promise<void> {
  const at = ['--worktree', /^(identity|folder):/.test(id) ? id : `id:${id}`]
  const { tabs } = (await runOrca(['tab', 'list', ...at], TAB_MS)) as { tabs?: { browserPageId: string; url: string }[] }
  const same = tabs?.find((tab) => httpUrl(tab.url) === url)
  const act = same ? ['switch', '--page', same.browserPageId] : ['create', '--url', url]
  await runOrca(['tab', ...act, ...at, '--focus'], TAB_MS)
}

/** タブを 1 つずつ開く。続けて押したときに、同じ URL のタブを 2 つ作らないためである */
let opening: Promise<unknown> = Promise.resolve()

/** 保存先の読み書きを 1 つずつ進める。続けて答えたときに、先の印を後の書き込みで消さないためである */
let queue: Promise<unknown> = Promise.resolve()
function oneByOne<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work)
  queue = run.catch(() => undefined)
  return run
}

/** 項目 1 つの印を書く。value が null なら消す */
function mark(orca: OrcaWorkerApi, key: string, id: string, value: number | string | null): Promise<void> {
  return oneByOne(async () => {
    const { [id]: _old, ...rest } = ((await orca.storage.get(key)) ?? {}) as Record<string, number | string>
    await orca.storage.set(key, value === null ? rest : { ...rest, [id]: value })
  })
}

/**
 * 保存した印のうち、今も台帳にある項目のものだけを残し、消えた項目の印は保存先からも消す。
 * 残しておくと、台帳を作り直して番号が振り直されたとき、新しい項目に古い印が当たる
 */
function marks<T extends number | string>(orca: OrcaWorkerApi, key: string, live: Set<string>): Promise<Record<string, T>> {
  return oneByOne(async () => {
    const before = ((await orca.storage.get(key)) ?? {}) as Record<string, T>
    const kept = Object.fromEntries(Object.entries(before).filter(([k]) => live.has(k)))
    if (Object.keys(kept).length !== Object.keys(before).length) await orca.storage.set(key, kept)
    return kept
  })
}

/** 保存した印をそのまま読む */
const saved = (orca: OrcaWorkerApi, key: string) => oneByOne(async () => ((await orca.storage.get(key)) ?? {}) as Record<string, number | string>)

type Workspace = Awaited<ReturnType<typeof listWorkspaces>>[number]

const listWorkspaces = async (orca: OrcaWorkerApi) => (await orca.host.call('workspace.list', {})).workspaces

/** 子の状態も付けて並べる。host API 1.7 より前の Orca は断るので、そのときは状態なしで並べる */
async function listWithStatus(orca: OrcaWorkerApi): Promise<Workspace[]> {
  try {
    return (await orca.host.call('workspace.list', { includeStatus: true })).workspaces
  } catch {
    return listWorkspaces(orca)
  }
}

function realpath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** このマシンのファイルしか読めない。SSH やペアリングした接続先のワークスペースは飛ばす */
const isLocal = (w: Workspace) => !w.hostId || w.hostId === 'local'

function readStores(workspaces: Workspace[]): Store[] {
  const stores = new Map<string, Store>()
  for (const w of workspaces) {
    if (!isLocal(w)) continue
    const path = storeOf(w.path)
    if (!path || stores.has(path)) continue
    const project = w.project || basename(dirname(dirname(path)))
    stores.set(path, { path, project, hq: readHq(path), items: readItems(path) })
  }
  return [...stores.values()]
}

async function collect(orca: OrcaWorkerApi, workspaces: Workspace[]): Promise<Snapshot> {
  const stores = readStores(workspaces)
  fit(stores.flatMap((s) => s.items))
  const live = new Set(stores.flatMap((s) => s.items.map((i) => `${s.path}#${i.id}`)))
  return {
    stores,
    sent: await marks(orca, SENT, live),
    hidden: await marks(orca, HIDDEN, live),
    answers: await marks(orca, ANSWERS, live)
  }
}

/** 保管先ごとの進捗。タスクも子も無い保管先は入れない */
async function collectProgress(orca: OrcaWorkerApi): Promise<Progress[]> {
  const workspaces = await listWithStatus(orca)
  // 印の片付けは items.list の側に任せ、ここでは読むだけにする
  const [sent, hidden] = [await saved(orca, SENT), await saved(orca, HIDDEN)]
  const states = new Map(workspaces.filter(isLocal).map((w) => [realpath(w.path), w.status?.state]))
  const statusOf = (worktree: string): ChildStatus => states.get(realpath(worktree)) ?? 'unknown'
  const all = readStores(workspaces).map((s): Progress => {
    const at = { path: s.path, project: s.project }
    try {
      const answered = (id: string) => `${s.path}#${id}` in sent || `${s.path}#${id}` in hidden
      return { ...at, ...readProgress(s.path, s.items, (i) => answered(i.id), statusOf) }
    } catch (error) {
      orca.log(`progress ${s.path}: ${(error as Error).message}`)
      return { ...at, groups: [], loose: [], at: null, stale: false, failed: true }
    }
  })
  return fitProgress(all.filter((p) => p.failed || p.groups.length > 0 || p.loose.length > 0))
}

/** ステータスバーに出す件数。人の番の依頼だけを数え、報告・知らせ済み・隠したものは数えない */
function openAsks(snapshot: Snapshot): number {
  return snapshot.stores
    .flatMap((s) => s.items.filter(isAsk).map((i) => `${s.path}#${i.id}`))
    .filter((key) => !snapshot.sent[key] && !snapshot.hidden[key]).length
}

/**
 * 台帳が書き換わったら、次の見回りを待たずに知らせる。HQ が足した依頼をすぐ出すためである。
 * 見張れない環境では POLL_MS ごとの見回りだけになる
 */
function watchStores(paths: string[], changed: () => void, progressChanged: () => void): void {
  for (const [path, watcher] of watchers) {
    if (paths.includes(path)) continue
    watcher.close()
    watchers.delete(path)
  }
  for (const path of paths) {
    if (watchers.has(path)) continue
    try {
      const watcher = watch(path, { recursive: true }, (_event, name) => {
        // 同じフォルダの runs/ には、実行中のコマンドの出力が書かれ続ける
        if (!name || /^(ledger|\.hq_to)/.test(String(name))) changed()
        if (!name || /^(tasks\b|[^/\\]+\.md$)/.test(String(name))) progressChanged()
      })
      watcher.on('error', () => {
        watcher.close()
        watchers.delete(path)
      })
      watchers.set(path, watcher)
    } catch {
      // 見回りに任せる
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let last = ''

  const refreshSoon = () => {
    clearTimeout(soon)
    soon = setTimeout(() => {
      refresh().catch((error) => orca.log(`refresh: ${(error as Error).message}`))
    }, 200)
  }

  // HQ は続けて何件も書くので、まとめて 1 回だけ知らせる
  const tellProgress = () => {
    clearTimeout(progressSoon)
    progressSoon = setTimeout(() => orca.panels.post('progress.changed', null), 200)
  }

  async function refresh(force = false): Promise<Snapshot> {
    const snapshot = await collect(orca, await listWorkspaces(orca))
    watchStores(snapshot.stores.map((s) => s.path), refreshSoon, tellProgress)
    const key = JSON.stringify(snapshot)
    if (force || key !== last) {
      last = key
      orca.panels.post('items.changed', snapshot)
      const open = openAsks(snapshot)
      await orca.host.call('statusBar.update', {
        id: 'asks',
        text: `Ask & TODO ${open}`,
        tone: open > 0 ? 'warning' : 'neutral',
        tooltip: `対応待ちの依頼 ${open} 件`
      })
    }
    return snapshot
  }

  orca.panels.handle('items.list', () => refresh())
  orca.panels.handle('progress.read', () => collectProgress(orca))

  orca.panels.handle('items.send', async ({ store, id, action, reply }) => {
    const snapshot = await collect(orca, await listWorkspaces(orca))
    const target = snapshot.stores.find((s) => s.path === store)
    const item = target?.items.find((i) => i.id === id)
    if (!target || !item) return { ok: false, message: `${id} は台帳にありません。すでに片付いた可能性があります` }
    if (!target.hq) return { ok: false, message: 'HQ の宛先がまだありません。HQ が orca.sh status を流すと送れるようになります' }
    const wrong = problem(item, action, reply)
    if (wrong) return { ok: false, message: wrong }
    try {
      await send(target.hq, notice(item, action, reply))
    } catch (error) {
      orca.log(`items.send ${id} ${action}: ${(error as Error).message}`)
      return { ok: false, message: `HQ へ送れませんでした: ${(error as Error).message}` }
    }
    // 詳細を尋ねただけでは、人の番は終わらない
    if (action !== 'detail') {
      await mark(orca, ANSWERS, `${store}#${id}`, summary(item, action, reply))
      await mark(orca, SENT, `${store}#${id}`, Date.now())
    }
    await refresh(true)
    const message = action === 'detail' ? `${id} の詳細を HQ に尋ねました` : `${id} を HQ へ知らせました`
    return { ok: true, message }
  })

  orca.panels.handle('items.hide', async ({ store, id, hidden }) => {
    await mark(orca, HIDDEN, `${store}#${id}`, hidden ? Date.now() : null)
    return refresh(true)
  })

  orca.panels.handle('page.open', async ({ url: given }) => {
    const url = httpUrl(given)
    if (!url) return { ok: false }
    try {
      // 順番を待つ間に切り替えられても、押したときのワークスペースに開く
      const id = (await orca.host.call('workspace.readContext', {}))?.workspaceId
      if (!id) throw new Error('前に出ているワークスペースがありません')
      const run = opening.then(() => openTab(id, url))
      opening = run.catch(() => undefined)
      await run
      return { ok: true }
    } catch (error) {
      orca.log(`page.open ${url}: ${(error as Error).message}`)
      return { ok: false }
    }
  })

  timer = setInterval(() => {
    refresh().catch((error) => orca.log(`refresh: ${(error as Error).message}`))
  }, POLL_MS)
  refresh().catch((error) => orca.log(`refresh: ${(error as Error).message}`))
}

export function deactivate(): void {
  clearInterval(timer)
  clearTimeout(soon)
  clearTimeout(progressSoon)
  for (const watcher of watchers.values()) watcher.close()
  watchers.clear()
}
