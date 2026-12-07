// HQ の台帳を読む。台帳の形は claude-skills の hq スキル（scripts/ledger.sh）が決めている。
// 形を変えるときは、あちらとこちらの両方を直す。
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Action, Item } from './protocol'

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

/** 番号の順に並べる。U2 は U10 より前 */
function byId(a: Item, b: Item): number {
  return a.id.localeCompare(b.id, 'en', { numeric: true })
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
      let fields: Record<string, string>
      try {
        fields = frontmatter(readFileSync(join(root, ledger, file), 'utf8'))
      } catch {
        continue
      }
      if (fields.state === 'done' || !KINDS.has(fields.kind ?? '')) continue
      const item: Item = {
        id: fields.id ?? file.replace(/\.md$/, ''),
        kind: fields.kind ?? '',
        sid: fields.session ?? '-',
        title: fields.title ?? '',
        host: fields.place === 'host',
        waiting: fields.state === 'wait'
      }
      // 無い欄は省く。値が undefined の欄があると、Orca がパネルへ渡すときに JSON にできず断る
      if (fields.command) item.command = fields.command
      items.push(item)
    }
  }
  return items.sort(byId)
}

/**
 * HQ のチャットへ送る文。どれも「<ID> <何をしたか>（Orca のパネルから）」で始める。
 * HQ はこれを、人がチャットに打った「U3 打った」「R3 について教えて」と同じに扱う。
 */
export function notice(item: Item, action: Action): string {
  const from = `（Orca のパネルから）: 「${item.title}」（依頼元 ${item.sid}）`
  switch (action) {
    case 'done':
      return `${item.id} 完了報告${from}が済みました。人がパネルの「完了報告」を押しました。`
    case 'withdraw':
      return `${item.id} 取り下げ${from}は不要になりました。人がパネルの「取り下げ」を押しました。台帳から片付けてください。`
    case 'detail':
      return `${item.id} について教えて${from}。人がパネルの「詳細」を押しました。`
  }
}
