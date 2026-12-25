// ワーカー。Orca に登録されたワークスペースから HQ の保管先を探し、台帳の未解決の項目を
// パネルとステータスバーへ出す。パネルでボタンが押されたら、HQ のチャットへ知らせる。
// ステータスバーの項目があるので、プラグインが有効な間はずっと動く。
import { execFile } from 'node:child_process'
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { fit, isAsk, notice, problem, readHq, readItems, storeOf, summary } from './ledger'
import type { Snapshot, Store } from './protocol'

const POLL_MS = 10_000
const SENT = 'sent'
const HIDDEN = 'hidden'
const ANSWERS = 'answers'
let timer: ReturnType<typeof setInterval> | undefined
let soon: ReturnType<typeof setTimeout> | undefined
/** 保管先のパス → 台帳の書き込みの見張り */
const watchers = new Map<string, FSWatcher>()

/** orca の CLI。Orca が渡す環境変数を先に見て、無ければ macOS の既定の置き場、最後に PATH を見る */
function orcaCli(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND
  if (fromEnv) return fromEnv
  const mac = '/Applications/Orca.app/Contents/Resources/bin/orca'
  return existsSync(mac) ? mac : 'orca'
}

/** HQ のチャットへ送る。宛先は orca_session_id:<ID> の形で受け、ID だけを渡す */
function send(hq: string, text: string): Promise<void> {
  const id = hq.replace(/^orca_session_id:/, '')
  return new Promise((resolve, reject) => {
    execFile(orcaCli(), ['agent', 'send', id, text, '--json'], { timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(stderr.trim() || error.message))
      try {
        const answer = JSON.parse(stdout)
        if (answer.ok) return resolve()
        reject(new Error(answer.error?.message ?? stdout))
      } catch {
        reject(new Error(stdout || 'orca agent send の結果を読めません'))
      }
    })
  })
}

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
    const saved = ((await orca.storage.get(key)) ?? {}) as Record<string, T>
    const kept = Object.fromEntries(Object.entries(saved).filter(([k]) => live.has(k)))
    if (Object.keys(kept).length !== Object.keys(saved).length) await orca.storage.set(key, kept)
    return kept
  })
}

async function collect(orca: OrcaWorkerApi): Promise<Snapshot> {
  const { workspaces } = await orca.host.call('workspace.list', {})
  const stores = new Map<string, Store>()
  for (const w of workspaces) {
    // このマシンのファイルしか読めない。SSH やペアリングした接続先のワークスペースは飛ばす
    if (w.hostId && w.hostId !== 'local') continue
    const path = storeOf(w.path)
    if (!path || stores.has(path)) continue
    const project = w.project || basename(dirname(dirname(path)))
    stores.set(path, { path, project, hq: readHq(path), items: readItems(path) })
  }
  fit([...stores.values()].flatMap((s) => s.items))
  const live = new Set([...stores.values()].flatMap((s) => s.items.map((i) => `${s.path}#${i.id}`)))
  return {
    stores: [...stores.values()],
    sent: await marks(orca, SENT, live),
    hidden: await marks(orca, HIDDEN, live),
    answers: await marks(orca, ANSWERS, live)
  }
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
function watchStores(paths: string[], changed: () => void): void {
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

  async function refresh(force = false): Promise<Snapshot> {
    const snapshot = await collect(orca)
    watchStores(snapshot.stores.map((s) => s.path), refreshSoon)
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

  orca.panels.handle('items.send', async ({ store, id, action, reply }) => {
    const snapshot = await collect(orca)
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

  timer = setInterval(() => {
    refresh().catch((error) => orca.log(`refresh: ${(error as Error).message}`))
  }, POLL_MS)
  refresh().catch((error) => orca.log(`refresh: ${(error as Error).message}`))
}

export function deactivate(): void {
  clearInterval(timer)
  clearTimeout(soon)
  for (const watcher of watchers.values()) watcher.close()
  watchers.clear()
}
