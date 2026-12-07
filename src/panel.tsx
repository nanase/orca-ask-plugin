// Ask & TODO のパネル。一覧はワーカーが台帳から読み、変わるたびに送ってくる。
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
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
  type PanelContext
} from 'orca'
import type { Action, Item, Snapshot, Store } from './protocol'

/** 画面の文言。何も無いときの文言は、案を並べて B 案（対応待ち）に決めた */
export const WORDS = {
  title: 'Ask & TODO',
  showReports: '報告を表示',
  empty: '対応待ちの依頼はありません',
  emptyReports: '対応待ちの依頼も報告もありません',
  done: '完了報告',
  withdraw: '取り下げ',
  detail: '詳細',
  hide: '非表示',
  sent: '送信済み',
  waiting: '子が停止中',
  hostCommand: '別の環境で打つコマンド',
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
/** 報告も出すか。パネルを閉じても覚えておく */
const showReports = atom('showReports', false, { persist: 'plugin' })

const MARK: Record<string, string> = { U: '🙋', merge: '🔀', close: '🔒', R: '📋' }

async function reload(): Promise<void> {
  try {
    set(snapshot, await plugin.request('items.list'))
  } catch (error) {
    set(result, { ok: false, title: '読み込みの失敗', message: `一覧を読めませんでした: ${(error as Error).message}` })
  }
}

async function send(store: Store, item: Item, action: Action): Promise<void> {
  set(sending, `${store.path}#${item.id}`)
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

function ItemCard({ store, item, sent }: { store: Store; item: Item; sent: boolean }) {
  const busy = read(sending) === `${store.path}#${item.id}`
  const off = busy || !store.hq
  const ask = item.kind !== 'R'
  return (
    <Card title={`${MARK[item.kind] ?? ''} ${item.id} ${item.sid}`} description={item.title}>
      <Stack gap="sm">
        {item.command ? <Code block>{item.command}</Code> : null}
        {item.host ? (
          <Text muted size="xs">
            {WORDS.hostCommand}
          </Text>
        ) : null}
        {sent || item.waiting ? (
          <Row gap="xs">
            {sent ? <Badge tone="success">{WORDS.sent}</Badge> : null}
            {item.waiting ? <Badge tone="warning">{WORDS.waiting}</Badge> : null}
          </Row>
        ) : null}
        <Row gap="xs" justify="between" wrap>
          <IconButton
            icon="close"
            label={WORDS.hide}
            tooltip="台帳は変えずに、このパネルでだけ非表示"
            variant="ghost"
            size="sm"
            onPress={() => hide(store.path, item.id, true)}
          />
          <Row gap="xs" wrap>
            {ask ? (
              <Button variant="ghost" size="sm" disabled={sent || off} onPress={() => send(store, item, 'withdraw')}>
                {WORDS.withdraw}
              </Button>
            ) : null}
            {ask ? (
              <Button tone="accent" icon="check" size="sm" disabled={sent || off} onPress={() => send(store, item, 'done')}>
                {WORDS.done}
              </Button>
            ) : (
              <Button variant="outline" size="sm" disabled={off} onPress={() => send(store, item, 'detail')}>
                {WORDS.detail}
              </Button>
            )}
          </Row>
        </Row>
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const value = read(snapshot)
  const last = read(result)
  const reports = read(showReports)
  const visible = (store: Store) =>
    store.items.filter((i) => (reports || i.kind !== 'R') && !value?.hidden[`${store.path}#${i.id}`])
  const stores = value ? value.stores.filter((s) => visible(s).length > 0) : []
  const hiddenCount = value ? Object.keys(value.hidden).length : 0
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>{WORDS.title}</Heading>
        <IconButton icon="refresh" label="再読み込み" variant="ghost" onPress={reload} />
      </Row>
      <Switch label={WORDS.showReports} checked={reports} onChange={(on) => set(showReports, on)} />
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
          <Stack gap="sm">
            <Heading level={3}>{store.project}</Heading>
            {store.hq ? null : (
              <Callout tone="warning" icon="warning">
                {WORDS.noHq}
              </Callout>
            )}
            {visible(store).map((item) => (
              <ItemCard store={store} item={item} sent={Boolean(value.sent[`${store.path}#${item.id}`])} />
            ))}
          </Stack>
        ))
      )}
      {value && hiddenCount > 0 ? (
        <Row justify="between">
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
