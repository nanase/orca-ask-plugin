// ワーカー。Orca に登録されたワークスペースから HQ の保管先を探し、台帳の未解決の項目を
// パネルとステータスバーへ出す。パネルでボタンが押されたら、HQ のチャットへ知らせる。
// ステータスバーの項目があるので、プラグインが有効な間はずっと動く。
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { isAsk, notice, readHq, readItems, storeOf } from './ledger'
import type { Snapshot, Store } from './protocol'

const POLL_MS = 10_000
const SENT = 'sent'
const HIDDEN = 'hidden'
let timer: ReturnType<typeof setInterval> | undefined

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

/**
 * 保存した印のうち、今も台帳にある項目のものだけを残し、消えた項目の印は保存先からも消す。
 * 残しておくと、台帳を作り直して番号が振り直されたとき、新しい項目に古い印が当たる
 */
async function marks(orca: OrcaWorkerApi, key: string, live: Set<string>): Promise<Record<string, number>> {
  const saved = ((await orca.storage.get(key)) ?? {}) as Record<string, number>
  const kept = Object.fromEntries(Object.entries(saved).filter(([k]) => live.has(k)))
  if (Object.keys(kept).length !== Object.keys(saved).length) await orca.storage.set(key, kept)
  return kept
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
  const live = new Set([...stores.values()].flatMap((s) => s.items.map((i) => `${s.path}#${i.id}`)))
  return {
    stores: [...stores.values()],
    sent: await marks(orca, SENT, live),
    hidden: await marks(orca, HIDDEN, live)
  }
}

/** ステータスバーに出す件数。人の番の依頼だけを数え、報告・知らせ済み・隠したものは数えない */
function openAsks(snapshot: Snapshot): number {
  return snapshot.stores
    .flatMap((s) => s.items.filter(isAsk).map((i) => `${s.path}#${i.id}`))
    .filter((key) => !snapshot.sent[key] && !snapshot.hidden[key]).length
}

export default function activate(orca: OrcaWorkerApi): void {
  let last = ''

  async function refresh(force = false): Promise<Snapshot> {
    const snapshot = await collect(orca)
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

  orca.panels.handle('items.send', async ({ store, id, action }) => {
    const snapshot = await collect(orca)
    const target = snapshot.stores.find((s) => s.path === store)
    const item = target?.items.find((i) => i.id === id)
    if (!target || !item) return { ok: false, message: `${id} は台帳にありません。すでに片付いた可能性があります` }
    if (!target.hq) return { ok: false, message: 'HQ の宛先がまだありません。HQ が orca.sh status を流すと送れるようになります' }
    try {
      await send(target.hq, notice(item, action))
    } catch (error) {
      orca.log(`items.send ${id} ${action}: ${(error as Error).message}`)
      return { ok: false, message: `HQ へ送れませんでした: ${(error as Error).message}` }
    }
    // 詳細を尋ねただけでは、人の番は終わらない
    if (action !== 'detail') await orca.storage.set(SENT, { ...snapshot.sent, [`${store}#${id}`]: Date.now() })
    await refresh(true)
    const message = {
      done: `${id} の完了を HQ へ知らせました`,
      withdraw: `${id} の取り下げを HQ へ知らせました`,
      detail: `${id} の詳細を HQ に尋ねました`
    }[action]
    return { ok: true, message }
  })

  orca.panels.handle('items.hide', async ({ store, id, hidden }) => {
    const snapshot = await collect(orca)
    const key = `${store}#${id}`
    const next = { ...snapshot.hidden }
    if (hidden) next[key] = Date.now()
    else delete next[key]
    await orca.storage.set(HIDDEN, next)
    return refresh(true)
  })

  timer = setInterval(() => {
    refresh().catch((error) => orca.log(`refresh: ${(error as Error).message}`))
  }, POLL_MS)
  refresh().catch((error) => orca.log(`refresh: ${(error as Error).message}`))
}

export function deactivate(): void {
  if (timer) clearInterval(timer)
}
