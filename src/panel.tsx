// Ask & TODO のパネル。一覧はワーカーが台帳から読み、変わるたびに送ってくる。
// 配置は、プロジェクトごとに畳める一行の一覧にした（案を並べて A 案に決めた）。
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  plugin,
  read,
  Row,
  set,
  Stack,
  Switch,
  Text,
  update,
  type PanelContext
} from 'orca'
import type { Action, Item, Snapshot, Store } from './protocol'

/** 画面の文言。何も無いときの文言は、案を並べて B 案（対応待ち）に決めた */
export const WORDS = {
  title: 'Ask & TODO',
  showReports: '報告',
  empty: '対応待ちの依頼はありません',
  emptyReports: '対応待ちの依頼も報告もありません',
  done: '完了報告',
  withdraw: '取り下げ',
  detail: '詳細',
  more: 'その他の操作',
  hide: '非表示',
  sent: '送信済み',
  waiting: '子が停止中',
  from: (sid: string) => `依頼元 ${sid}`,
  hostCommand: '別の環境で打つコマンド',
  count: (n: number) => `${n} 件`,
  hidden: (n: number) => `非表示 ${n} 件`,
  unhideAll: 'すべて表示',
  noHq: 'HQ の宛先がまだありません。HQ が orca.sh status を流すと送れるようになります。'
}

/** ワーカーが最後に送ってきた一覧。答えが来るまでは null */
const snapshot = atom<Snapshot | null>(null)
/** 最後に押したボタンの結果 */
const result = atom<{ ok: boolean; title: string; message: string } | null>(null)
/** 送っている途中の項目（保管先#ID） */
const sending = atom<string | null>(null)
/** 「…」で開いている項目（保管先#ID）。開くのは 1 件だけ */
const opened = atom<string | null>(null)
/** 報告も出すか。パネルを閉じても覚えておく */
const showReports = atom('showReports', false, { persist: 'plugin' })
/** 畳んだプロジェクト（保管先のパス → true）。パネルを閉じても覚えておく */
const folded = atom<Record<string, boolean>>('folded', {}, { persist: 'plugin' })

const MARK: Record<string, string> = { U: '🙋', merge: '🔀', close: '🔒', R: '📋' }

const keyOf = (store: Store, item: Item) => `${store.path}#${item.id}`

async function reload(): Promise<void> {
  try {
    set(snapshot, await plugin.request('items.list'))
  } catch (error) {
    set(result, { ok: false, title: '読み込みの失敗', message: `一覧を読めませんでした: ${(error as Error).message}` })
  }
}

async function send(store: Store, item: Item, action: Action): Promise<void> {
  set(sending, keyOf(store, item))
  try {
    const answer = await plugin.request('items.send', { store: store.path, id: item.id, action })
    set(result, { ...answer, title: answer.ok ? '送信済み' : '送信の失敗' })
  } catch (error) {
    set(result, { ok: false, title: '送信の失敗', message: `送れませんでした: ${(error as Error).message}` })
  } finally {
    set(sending, null)
  }
}

async function hide(store: string, id: string, hidden: boolean): Promise<void> {
  set(snapshot, await plugin.request('items.hide', { store, id, hidden }))
}

async function unhideAll(value: Snapshot): Promise<void> {
  for (const key of Object.keys(value.hidden)) {
    const at = key.lastIndexOf('#')
    await hide(key.slice(0, at), key.slice(at + 1), false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('items.changed', (payload) => set(snapshot, payload)))
  void reload()
}

/** 1 件を 1 行で出す。右端のボタンで完了報告（報告なら詳細）し、「…」で残りの操作と中身を開く */
function ItemLine({ store, item, sent }: { store: Store; item: Item; sent: boolean }) {
  const key = keyOf(store, item)
  const busy = read(sending) === key
  const open = read(opened) === key
  const off = busy || !store.hq
  const ask = item.kind !== 'R'
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center">
        <Box grow>
          <Text truncate>{`${MARK[item.kind] ?? ''} ${item.id} ${item.title}`}</Text>
        </Box>
        {item.waiting ? <Badge tone="warning">{WORDS.waiting}</Badge> : null}
        {sent ? (
          <Badge tone="success">{WORDS.sent}</Badge>
        ) : ask ? (
          <IconButton icon="check" label={WORDS.done} tone="success" variant="ghost" size="sm" disabled={off} onPress={() => send(store, item, 'done')} />
        ) : (
          <IconButton icon="info" label={WORDS.detail} variant="ghost" size="sm" disabled={off} onPress={() => send(store, item, 'detail')} />
        )}
        <IconButton
          icon="more"
          label={WORDS.more}
          variant="ghost"
          size="sm"
          onPress={() => update(opened, (now) => (now === key ? null : key))}
        />
      </Row>
      {open ? (
        <Box paddingX="md" paddingY="xs">
          <Stack gap="xs">
            {item.command ? <Code block>{item.command}</Code> : null}
            <Text muted size="xs">
              {[WORDS.from(item.sid), item.host ? WORDS.hostCommand : ''].filter(Boolean).join(' · ')}
            </Text>
            <Row gap="xs" justify="end">
              <Button variant="ghost" size="sm" onPress={() => hide(store.path, item.id, true)}>
                {WORDS.hide}
              </Button>
              {ask ? (
                <Button variant="outline" size="sm" disabled={sent || off} onPress={() => send(store, item, 'withdraw')}>
                  {WORDS.withdraw}
                </Button>
              ) : null}
            </Row>
          </Stack>
        </Box>
      ) : null}
    </Stack>
  )
}

export default function Panel() {
  const value = read(snapshot)
  const last = read(result)
  const reports = read(showReports)
  const closed = read(folded)
  const visible = (store: Store) =>
    store.items.filter((i) => (reports || i.kind !== 'R') && !value?.hidden[keyOf(store, i)])
  const stores = value ? value.stores.filter((s) => visible(s).length > 0) : []
  const hiddenCount = value ? Object.keys(value.hidden).length : 0
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading>{WORDS.title}</Heading>
        <Row gap="xs" align="center">
          <Switch label={WORDS.showReports} checked={reports} onChange={(on) => set(showReports, on)} />
          <IconButton icon="refresh" label="再読み込み" variant="ghost" size="sm" onPress={reload} />
        </Row>
      </Row>
      {last ? (
        <Callout tone={last.ok ? 'success' : 'danger'} icon={last.ok ? 'check' : 'error'} title={last.title}>
          {last.message}
        </Callout>
      ) : null}
      {value === null ? (
        <Text muted>読み込み中…</Text>
      ) : stores.length === 0 ? (
        <EmptyState icon="check" title={reports ? WORDS.emptyReports : WORDS.empty} />
      ) : (
        stores.map((store) => (
          <Collapsible
            title={store.project}
            description={WORDS.count(visible(store).length)}
            open={!closed[store.path]}
            onChange={(open) => update(folded, (now) => ({ ...now, [store.path]: !open }))}
          >
            <Stack gap="xs">
              {store.hq ? null : (
                <Callout tone="warning" icon="warning">
                  {WORDS.noHq}
                </Callout>
              )}
              {visible(store).map((item) => (
                <ItemLine store={store} item={item} sent={Boolean(value.sent[keyOf(store, item)])} />
              ))}
            </Stack>
          </Collapsible>
        ))
      )}
      {value && hiddenCount > 0 ? (
        <Row justify="between" align="center">
          <Text muted size="xs">
            {WORDS.hidden(hiddenCount)}
          </Text>
          <Button variant="ghost" size="sm" onPress={() => unhideAll(value)}>
            {WORDS.unhideAll}
          </Button>
        </Row>
      ) : null}
    </Stack>
  )
}
