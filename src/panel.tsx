// Ask & TODO のパネル。一覧はワーカーが台帳から読み、変わるたびに送ってくる。
// 依頼・報告・進捗をタブで切り替える（案を並べて A 案に決めた）。一覧はプロジェクトごとに畳める。
// 1 件を開くと、パネル全体がその依頼に答える画面になる（案を並べて B 案に決めた）。
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  Code,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  IconButton,
  List,
  ListItem,
  Markdown,
  plugin,
  RadioGroup,
  read,
  Row,
  set,
  shell,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  update,
  type IconName,
  type PanelContext,
  type Tone
} from 'orca'
import { planned, ProgressView, readNow, watchProgress } from './progress'
import { isAsk, isUrgent, pickedIn, type Action, type Item, type Picks, type Priority, type Question, type Reply, type Snapshot, type Store } from './protocol'

/** ページが開くのを待つ時間。タブの操作が遅いときに、失敗を知らせた後でタブが開かないよう長く取る */
const OPEN_MS = 60_000

/** 画面の文言。何も無いときの文言は、案を並べて B 案（対応待ち）に決めた */
export const WORDS = {
  title: 'Ask & TODO',
  tabs: '表示の切り替え',
  ask: '依頼',
  report: '報告',
  progress: '進捗',
  urgent: (n: number) => `急ぎ ${n}`,
  empty: '対応待ちの依頼はありません',
  emptyReports: '報告はありません',
  back: '← 戻る',
  done: '完了報告',
  withdraw: '取り下げ',
  detail: 'HQ に詳細を聞く',
  hide: '非表示',
  ok: 'OK',
  fix: '修正の依頼',
  fixNote: '直してほしい所',
  fixExample: '例: 見出しの下の余白を狭く',
  fixSend: '修正の依頼を送信',
  cancel: '戻る',
  note: '自由記述',
  noteExample: '例: C をもとに、A の要素も入れてほしい',
  choose: '回答を送信',
  recommend: (label: string) => `おすすめ ${label}`,
  recommended: (label: string) => `${label}（おすすめ）`,
  multiple: '複数選択可',
  seen: '確認済み',
  reply: '返信',
  replyExample: '任意',
  replySend: '返信を送信',
  sent: '送信済み',
  again: '送り直し',
  waiting: '子が停止中',
  from: (sid: string) => `依頼元 ${sid}`,
  hostCommand: '別の環境で打つコマンド',
  longCommand: 'コマンドが長いため、ここには表示できません。HQ のチャットの一覧から写してください。',
  noQuestions: '選択肢を読めませんでした。答えを自由記述に書いてください。',
  count: (n: number, urgent: number) => (urgent > 0 ? `${n} 件 · 急ぎ ${urgent} 件` : `${n} 件`),
  hidden: (n: number) => `非表示 ${n} 件`,
  unhideAll: 'すべて表示',
  openFailed: 'Orca のタブで開けませんでした',
  openOutside: 'ブラウザで開く',
  noHq: 'HQ の宛先がまだありません。HQ が orca.sh status を流すと送れるようになります。'
}

const PRIORITY: Record<Priority, { label: string; tone: Tone }> = {
  urgent: { label: '急ぎ', tone: 'danger' },
  soon: { label: '早めに', tone: 'warning' },
  anytime: { label: 'いつでも', tone: 'neutral' }
}

/** 種類ごとのアイコンと、リンクのボタンの文言 */
const LOOK: Record<string, { icon: IconName; open: string }> = {
  approve: { icon: 'globe', open: '確認ページを開く' },
  choose: { icon: 'layers', open: '確認ページを開く' },
  U: { icon: 'terminal', open: 'ページを開く' },
  merge: { icon: 'branch', open: 'PR を開く' },
  close: { icon: 'check', open: 'issue を開く' },
  R: { icon: 'file-text', open: 'ページを開く' }
}

/** 書きかけの答え。番号が振り直された別の依頼に当てないよう、見出しも控える */
type Draft = Reply & { title: string; fixing?: boolean }

/** ワーカーが最後に送ってきた一覧。答えが来るまでは null */
const snapshot = atom<Snapshot | null>(null)
/** 最後に押したボタンの結果 */
const result = atom<{ ok: boolean; title: string; message: string } | null>(null)
/** 送っている途中の項目（保管先#ID）と、送っている中身 */
const sending = atom<Record<string, Action>>({})
/** ページを Orca のタブで開けなかった項目（保管先#ID → true） */
const unopened = atom<Record<string, boolean>>({})
/** 開いている項目（保管先#ID）。null なら一覧。パネルを閉じても、答えかけの依頼へ戻る */
const opened = atom<string | null>('opened', null, { persist: 'plugin' })
/** 送信済みの答えを送り直そうとしている項目（保管先#ID） */
const redoing = atom<string | null>('redoing', null)
type View = 'ask' | 'report' | 'progress'
/** 開いているタブ。パネルを閉じても覚えておく */
const view = atom<View>('view', 'ask', { persist: 'plugin' })
/** 畳んだプロジェクト（保管先のパス → true）。パネルを閉じても覚えておく */
const folded = atom<Record<string, boolean>>('folded', {}, { persist: 'plugin' })
/** 書きかけの答え（保管先#ID）。パネルを閉じても覚えておく */
const drafts = atom<Record<string, Draft>>('drafts', {}, { persist: 'plugin' })
/**
 * パネルを開いてから書いた答え。送り終えたものは null にする。drafts より先に見る。
 * ワークスペースを切り替えると、Orca が drafts を少し前の保存済みの値へ戻すためである
 */
const live = atom<Record<string, Draft | null>>({})

const keyOf = (store: Store, item: Item) => `${store.path}#${item.id}`
const lookOf = (item: Item) => LOOK[item.ask ?? item.kind] ?? LOOK.U

function draftOf(key: string, item: Item): Draft {
  const now = read(live)
  const saved = key in now ? now[key] : read(drafts)[key]
  return saved?.title === item.title ? saved : { title: item.title }
}

/** 書きかけを残す。null なら消す。drafts が古い値へ戻されていても、ほかの依頼の分を古いまま保存しない */
function save(key: string, draft: Draft | null): void {
  update(live, (now) => ({ ...now, [key]: draft }))
  const all = { ...read(drafts), ...read(live) }
  set(drafts, Object.fromEntries(Object.entries(all).flatMap(([k, d]) => (d ? [[k, d]] : []))))
}

function patch(key: string, item: Item, part: Partial<Draft>): void {
  save(key, { ...draftOf(key, item), ...part })
}

/** 選んだもの。依頼が書き直されて消えた選択肢は、選んでいないものとして扱う */
function picksOf(key: string, item: Item): Picks {
  const { picks } = draftOf(key, item)
  return Object.fromEntries(
    (item.questions ?? []).flatMap((q): [string, string | string[]][] => {
      const saved = pickedIn(picks, q.name)
      const kept = q.options.filter((o) => saved.includes(o.label))
      const labels = (kept.length > 1 ? kept.filter((o) => !o.exclusive) : kept).map((o) => o.label)
      if (q.multiple) return labels.length > 0 ? [[q.name, labels]] : []
      return labels.length === 1 ? [[q.name, labels[0]]] : []
    })
  )
}

function pick(key: string, item: Item, q: Question, label: string, on = true): void {
  const picks = picksOf(key, item)
  const next = (): string | string[] => {
    if (!q.multiple) return label
    const alone = (x: string) => q.options.some((o) => o.label === x && o.exclusive)
    const others = pickedIn(picks, q.name).filter((x) => x !== label)
    if (!on) return others
    return alone(label) ? [label] : [...others.filter((x) => !alone(x)), label]
  }
  patch(key, item, { picks: { ...picks, [q.name]: next() } })
}

function show(key: string | null): void {
  set(result, null)
  set(redoing, null)
  set(unopened, {})
  set(opened, key)
}

async function reload(): Promise<void> {
  try {
    set(snapshot, await plugin.request('items.list'))
  } catch (error) {
    set(result, { ok: false, title: '読み込みの失敗', message: `一覧を読めませんでした: ${(error as Error).message}` })
  }
}

async function send(store: Store, item: Item, action: Action, reply?: Reply): Promise<void> {
  const key = keyOf(store, item)
  // 送り終える前に別の画面へ移っていても、どの依頼のことか分かるようにする
  const failed = `${item.id} の送信の失敗`
  update(sending, (now) => ({ ...now, [key]: action }))
  set(result, null)
  try {
    const answer = await plugin.request('items.send', { store: store.path, id: item.id, action, ...(reply ? { reply } : {}) })
    // 送れた答えは「送信済み」として本文に出る
    if (!answer.ok || action === 'detail') set(result, { ...answer, title: answer.ok ? '送信済み' : failed })
    if (answer.ok && action !== 'detail') {
      save(key, null)
      // 送っている間に、別の依頼の「送り直し」を始めていることがある
      if (read(redoing) === key) set(redoing, null)
    }
  } catch (error) {
    set(result, { ok: false, title: failed, message: `送れませんでした: ${(error as Error).message}` })
  } finally {
    update(sending, ({ [key]: _done, ...rest }) => rest)
  }
}

/** ページを Orca のタブで開く。開けなければ、その項目に知らせを出す */
async function openPage(key: string, url: string): Promise<void> {
  update(unopened, (now) => ({ ...now, [key]: false }))
  const { ok } = await plugin.request('page.open', { url }, { timeoutMs: OPEN_MS }).catch(() => ({ ok: false }))
  if (!ok) update(unopened, (now) => ({ ...now, [key]: true }))
}

/** ページを Orca の外の、既定のブラウザで開く */
async function openOutside(key: string, url: string): Promise<void> {
  try {
    const { opened: done } = await shell.openExternal(url)
    if (done) update(unopened, (now) => ({ ...now, [key]: false }))
  } catch (error) {
    set(result, { ok: false, title: 'ページを開けません', message: `${url}: ${(error as Error).message}` })
  }
}

async function hide(store: string, id: string, hidden: boolean): Promise<void> {
  set(snapshot, await plugin.request('items.hide', { store, id, hidden }))
}

async function unhideAll(items: { store: Store; item: Item }[]): Promise<void> {
  for (const { store, item } of items) await hide(store.path, item.id, false)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('items.changed', (payload) => set(snapshot, payload)))
  void reload()
  watchProgress(ctx, () => read(view) === 'progress')
}

function Result() {
  const last = read(result)
  if (!last) return null
  return (
    <Callout tone={last.ok ? 'success' : 'danger'} icon={last.ok ? 'check' : 'error'} title={last.title}>
      {last.message}
    </Callout>
  )
}

/** 優先度・理由・状態の 1 行。どれも無ければ何も出さない */
function Status({ item, sent }: { item: Item; sent: boolean }) {
  if (!sent && !item.priority && !item.waiting && !item.reason) return null
  return (
    <Row gap="xs" align="center" wrap>
      {sent ? <Badge tone="success">{WORDS.sent}</Badge> : null}
      {!sent && item.priority ? <Badge tone={PRIORITY[item.priority].tone}>{PRIORITY[item.priority].label}</Badge> : null}
      {!sent && item.waiting ? <Badge tone="warning">{WORDS.waiting}</Badge> : null}
      {item.reason ? (
        <Text muted size="xs">
          {item.reason}
        </Text>
      ) : null}
    </Row>
  )
}

/** Orca のタブで開けなかった知らせと、外のブラウザで開くボタン */
function OpenFailed({ at, url }: { at: string; url: string }) {
  if (!read(unopened)[at]) return null
  return (
    <Callout tone="danger" icon="error" title={WORDS.openFailed}>
      <Button variant="outline" size="sm" icon="open-external" onPress={() => openOutside(at, url)}>
        {WORDS.openOutside}
      </Button>
    </Callout>
  )
}

/** 一覧の 1 件。押すと答える画面を開き、右端のボタンでページを直に開く */
function ItemLine({ store, item, sent }: { store: Store; item: Item; sent: boolean }) {
  const look = lookOf(item)
  const key = keyOf(store, item)
  const { url } = item
  return (
    <Stack gap="xs">
      <Row gap="none" align="start">
        <Box grow>
          <List label={item.title}>
            <ListItem title={item.id.startsWith(`${item.kind}-`) ? item.title : `${item.id} ${item.title}`} icon={look.icon} onPress={() => show(key)}>
              <Status item={item} sent={sent} />
            </ListItem>
          </List>
        </Box>
        {url ? <IconButton icon="link" label={look.open} variant="ghost" size="sm" onPress={() => openPage(key, url)} /> : null}
      </Row>
      {url ? <OpenFailed at={key} url={url} /> : null}
    </Stack>
  )
}

/** 選ぶ項目 1 つ。文を読んで選ぶものは全部の文を縦に並べ、記号だけで足りるものは横に並べる */
function Choice({ q, picked, disabled, onPick }: { q: Question; picked: string[]; disabled: boolean; onPick: (label: string, on?: boolean) => void }) {
  const hasText = q.options.some((o) => o.text)
  const nameOfOption = (label: string) => (label === q.recommend ? WORDS.recommended(label) : label)
  if (q.multiple) {
    const boxes = q.options.map((o) => (
      <Checkbox
        key={o.label}
        label={nameOfOption(o.label)}
        {...(o.text ? { description: o.text } : {})}
        checked={picked.includes(o.label)}
        disabled={disabled}
        onChange={(on) => onPick(o.label, on)}
      />
    ))
    return (
      <Field label={q.name} description={WORDS.multiple}>
        {hasText ? (
          <Stack gap="sm">{boxes}</Stack>
        ) : (
          <Row gap="md" wrap>
            {boxes}
          </Row>
        )}
      </Field>
    )
  }
  if (hasText) {
    return (
      <RadioGroup
        label={q.name}
        value={picked[0] ?? ''}
        disabled={disabled}
        options={q.options.map((o) => ({ value: o.label, label: nameOfOption(o.label), ...(o.text ? { description: o.text } : {}) }))}
        onChange={(label) => onPick(label)}
      />
    )
  }
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center" wrap>
        <Text weight="medium">{q.name}</Text>
        {q.recommend ? (
          <Text muted size="xs">
            {WORDS.recommend(q.recommend)}
          </Text>
        ) : null}
      </Row>
      <Row gap="xs" wrap>
        {q.options.map((o) => {
          // 色だけでは選んだものを見分けられないテーマがあるので、チェックの印も付ける
          const look = picked.includes(o.label)
            ? ({ variant: 'solid', tone: 'accent', icon: 'check' } as const)
            : ({ variant: 'outline', ...(o.label === q.recommend ? { icon: 'star' as const } : {}) } as const)
          return (
            <Button key={o.label} size="sm" {...look} disabled={disabled} onPress={() => onPick(o.label)}>
              {o.label}
            </Button>
          )
        })}
      </Row>
    </Stack>
  )
}

/** 答える所。種類ごとにボタンと入力欄を変える */
function Answer({ store, item }: { store: Store; item: Item }) {
  const key = keyOf(store, item)
  const draft = draftOf(key, item)
  // 送っている間は書き足せないようにする。送り終えると書きかけを消すためである
  const doing = read(sending)[key]
  const busy = doing !== undefined && doing !== 'detail'
  const off = doing !== undefined || !store.hq
  // ボタンを押したときは、押した時点の文を読み直す。描いた時点の文だと、打った直後に押すと最後の文字が欠ける
  const typedNote = () => draftOf(key, item).note?.trim() ?? ''
  const note = typedNote()
  // value ではなく defaultValue で渡し、打っている間は入力欄へ値を書き戻さない。
  // 書き戻すと、遅れて届いた古い文で日本語の変換が途中で確定することがある
  const field = (label: string, placeholder: string) => (
    <Textarea label={label} rows={3} maxLength={2000} defaultValue={draft.note ?? ''} placeholder={placeholder} disabled={busy} onChange={(text) => patch(key, item, { note: text })} />
  )

  if (item.ask === 'approve') {
    return draft.fixing ? (
      <Stack gap="sm">
        {field(WORDS.fixNote, WORDS.fixExample)}
        <Row gap="xs" justify="end">
          <Button variant="ghost" size="sm" onPress={() => patch(key, item, { fixing: false })}>
            {WORDS.cancel}
          </Button>
          <Button size="sm" disabled={off || !note} onPress={() => send(store, item, 'fix', { note: typedNote() })}>
            {WORDS.fixSend}
          </Button>
        </Row>
      </Stack>
    ) : (
      <Row gap="xs" wrap>
        <Button size="sm" icon="check" disabled={off} onPress={() => send(store, item, 'ok')}>
          {WORDS.ok}
        </Button>
        <Button size="sm" variant="outline" icon="edit" disabled={off} onPress={() => patch(key, item, { fixing: true })}>
          {WORDS.fix}
        </Button>
      </Row>
    )
  }

  if (item.ask === 'choose') {
    const questions = item.questions ?? []
    const picks = picksOf(key, item)
    const ready = note !== '' || (questions.length > 0 && questions.every((q) => picks[q.name]))
    const submit = () => {
      const last = typedNote()
      return send(store, item, 'choose', { picks: picksOf(key, item), ...(last ? { note: last } : {}) })
    }
    return (
      <Stack gap="md">
        {questions.length === 0 ? <Text muted>{WORDS.noQuestions}</Text> : null}
        {questions.map((q) => (
          <Choice key={q.name} q={q} picked={pickedIn(picks, q.name)} disabled={busy} onPick={(label, on) => pick(key, item, q, label, on)} />
        ))}
        {field(WORDS.note, WORDS.noteExample)}
        <Row justify="end">
          <Button size="sm" disabled={off || !ready} onPress={submit}>
            {WORDS.choose}
          </Button>
        </Row>
      </Stack>
    )
  }

  if (item.kind === 'R') {
    const submit = () => {
      const last = typedNote()
      return last ? send(store, item, 'reply', { note: last }) : send(store, item, 'seen')
    }
    return (
      <Stack gap="sm">
        {field(WORDS.reply, WORDS.replyExample)}
        <Row gap="xs" justify="between" wrap>
          <Button variant="ghost" size="sm" disabled={off} onPress={() => send(store, item, 'detail')}>
            {WORDS.detail}
          </Button>
          <Button size="sm" disabled={off} onPress={submit}>
            {note ? WORDS.replySend : WORDS.seen}
          </Button>
        </Row>
      </Stack>
    )
  }

  return (
    <Row>
      <Button size="sm" icon="check" disabled={off} onPress={() => send(store, item, 'done')}>
        {WORDS.done}
      </Button>
    </Row>
  )
}

/** 1 件に答える画面 */
function Detail({ store, item, value }: { store: Store; item: Item; value: Snapshot }) {
  const key = keyOf(store, item)
  const sent = Boolean(value.sent[key]) && read(redoing) !== key
  const { url } = item
  return (
    <Stack gap="md">
      <Row gap="xs" justify="between" align="center">
        <Button variant="ghost" size="sm" onPress={() => show(null)}>
          {WORDS.back}
        </Button>
        <Text muted size="xs">{`${item.id} · ${store.project}`}</Text>
      </Row>
      <Stack gap="xs">
        <Heading>{item.title}</Heading>
        <Status item={item} sent={false} />
      </Stack>
      <Result />
      {store.hq ? null : (
        <Callout tone="warning" icon="warning">
          {WORDS.noHq}
        </Callout>
      )}
      {item.about ? <Text>{item.about}</Text> : null}
      {url ? (
        <Stack gap="xs">
          <Row gap="xs" align="center">
            <Button variant="outline" size="sm" icon="link" onPress={() => openPage(key, url)}>
              {lookOf(item).open}
            </Button>
            <IconButton icon="open-external" label={WORDS.openOutside} variant="ghost" size="sm" onPress={() => openOutside(key, url)} />
          </Row>
          <OpenFailed at={key} url={url} />
          <Text muted size="xs" truncate>
            {url.replace(/^https?:\/\//, '')}
          </Text>
        </Stack>
      ) : null}
      {item.command ? <Code block>{item.command}</Code> : null}
      {item.longCommand ? <Text muted>{WORDS.longCommand}</Text> : null}
      {item.command && item.host ? (
        <Text muted size="xs">
          {WORDS.hostCommand}
        </Text>
      ) : null}
      {item.detail ? <Markdown content={item.detail} /> : null}
      {sent ? (
        <Stack gap="xs">
          <Callout tone="success" icon="check" title={WORDS.sent}>
            {value.answers[key] ?? ''}
          </Callout>
          <Row justify="end">
            <Button variant="ghost" size="sm" onPress={() => set(redoing, key)}>
              {WORDS.again}
            </Button>
          </Row>
        </Stack>
      ) : (
        <Answer key={`${key} ${item.title}`} store={store} item={item} />
      )}
      <Row gap="xs" justify="between" align="center">
        <Text muted size="xs">
          {WORDS.from(item.sid)}
        </Text>
        <Row gap="none">
          <Button
            variant="ghost"
            size="xs"
            onPress={() => {
              show(null)
              return hide(store.path, item.id, true)
            }}
          >
            {WORDS.hide}
          </Button>
          {item.kind !== 'R' && !sent ? (
            <Button variant="ghost" size="xs" disabled={key in read(sending) || !store.hq} onPress={() => send(store, item, 'withdraw')}>
              {WORDS.withdraw}
            </Button>
          ) : null}
        </Row>
      </Row>
    </Stack>
  )
}

/** 依頼か報告の一覧。非表示にしたものの件数も、この種類の分だけを出す */
function Items({ value, kind }: { value: Snapshot; kind: 'ask' | 'report' }) {
  const closed = read(folded)
  const all = value.stores.map((store) => ({ store, items: store.items.filter((i) => isAsk(i) === (kind === 'ask')) }))
  const shown = all.map(({ store, items }) => ({ store, items: items.filter((i) => !value.hidden[keyOf(store, i)]) })).filter(({ items }) => items.length > 0)
  const hidden = all.flatMap(({ store, items }) => items.filter((i) => value.hidden[keyOf(store, i)]).map((item) => ({ store, item })))
  return (
    <Stack gap="sm">
      {shown.length === 0 ? <EmptyState icon="check" title={kind === 'ask' ? WORDS.empty : WORDS.emptyReports} /> : null}
      {shown.map(({ store, items }) => (
        <Collapsible
          key={store.path}
          title={store.project}
          description={WORDS.count(items.length, items.filter((i) => isUrgent(i) && !value.sent[keyOf(store, i)]).length)}
          open={!closed[store.path]}
          onChange={(open) => update(folded, (before) => ({ ...before, [store.path]: !open }))}
        >
          <Stack gap="xs">
            {store.hq ? null : (
              <Callout tone="warning" icon="warning">
                {WORDS.noHq}
              </Callout>
            )}
            {items.map((item) => (
              <ItemLine key={item.id} store={store} item={item} sent={Boolean(value.sent[keyOf(store, item)])} />
            ))}
          </Stack>
        </Collapsible>
      ))}
      {hidden.length > 0 ? (
        <Row justify="between" align="center">
          <Text muted size="xs">
            {WORDS.hidden(hidden.length)}
          </Text>
          <Button variant="ghost" size="sm" onPress={() => unhideAll(hidden)}>
            {WORDS.unhideAll}
          </Button>
        </Row>
      ) : null}
    </Stack>
  )
}

export default function Panel() {
  const value = read(snapshot)
  const at = read(view)
  const now = read(opened)
  for (const store of value?.stores ?? []) {
    const item = store.items.find((i) => keyOf(store, i) === now)
    if (value && item) return <Detail store={store} item={item} value={value} />
  }
  // まだ答えていない項目。タブと見出しの件数に使う
  const waiting = (value?.stores ?? []).flatMap((s) => s.items.filter((i) => !value?.sent[keyOf(s, i)] && !value?.hidden[keyOf(s, i)]))
  const urgent = waiting.filter(isUrgent).length
  const label = (name: string, count: string | number) => (count ? `${name} ${count}` : name)
  const list = (kind: 'ask' | 'report') => (value ? <Items value={value} kind={kind} /> : <Text muted>読み込み中…</Text>)
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading>{WORDS.title}</Heading>
          {urgent > 0 ? <Badge tone="danger">{WORDS.urgent(urgent)}</Badge> : null}
        </Row>
        <IconButton
          icon="refresh"
          label="再読み込み"
          variant="ghost"
          size="sm"
          onPress={() => {
            readNow()
            return reload()
          }}
        />
      </Row>
      <Result />
      <Tabs
        label={WORDS.tabs}
        value={at}
        onChange={(next) => {
          set(view, next as View)
          if (next === 'progress') readNow()
        }}
      >
        <Tab value="ask" label={label(WORDS.ask, waiting.filter(isAsk).length)}>
          {list('ask')}
        </Tab>
        <Tab value="report" label={label(WORDS.report, waiting.filter((i) => !isAsk(i)).length)}>
          {list('report')}
        </Tab>
        <Tab value="progress" label={label(WORDS.progress, planned())}>
          <ProgressView onAsk={show} />
        </Tab>
      </Tabs>
    </Stack>
  )
}
