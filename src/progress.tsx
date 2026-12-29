// 「進捗」のタブ。全体の割合のグラフから、まとまり・タスク・段階の順に開く。
import { atom, Box, Button, Callout, Collapsible, EmptyState, Heading, List, ListItem, plugin, read, RelativeTime, Row, set, Stack, Text, update, type PanelContext, type Tone } from 'orca'
import { countOf, type Progress, type State, type Task } from './protocol'

/** 進捗のタブを見ている間に読み直す間隔。Orca に子の状態を尋ねるので、これより細かくしない */
export const READ_MS = 10_000
const TICK_MS = 2_000
/** 開いた区分に並べる名前の上限。多すぎると、Orca がパネルをまるごと描かない */
const NAMES = 100
/** 動いているタスクがこれより多ければ、段階の一覧を開けるようにしない。理由は NAMES と同じ */
const STEPPED = 40

export const WORDS = {
  empty: 'タスクはまだありません',
  noPlan: 'タスクの一覧がまだないため、進行中の分だけを表示しています。',
  running: '進行中のタスク',
  loose: '計画にないタスク',
  failed: '進捗を読めませんでした',
  loading: '読み込み中…',
  stale: '古い情報の可能性があります',
  written: 'HQ の記録 ',
  openAsk: '依頼を開く',
  ratio: (all: number, done: number) => `${all} 件中 ${done} 件完了`,
  count: (n: number) => `${n} 件`,
  rest: (n: number) => `ほか ${n} 件`,
  old: (hours: number) => `（${hours} 時間前の記録）`
}

/** 色と印。色だけに頼らない */
export const LOOK: Record<State, { label: string; mark: string; tone?: Tone }> = {
  done: { label: '完了', mark: '✓', tone: 'success' },
  working: { label: '作業中', mark: '▶\uFE0E', tone: 'accent' },
  idle: { label: '待機中', mark: '‖', tone: 'accent' },
  stopped: { label: '停止', mark: '!', tone: 'danger' },
  you: { label: 'あなたの番', mark: '⚑\uFE0E', tone: 'warning' },
  unknown: { label: '不明', mark: '?' },
  todo: { label: '未着手', mark: '○' }
}
/** グラフと凡例に並べる順。終わったものから左に置く */
const ORDER: State[] = ['done', 'working', 'idle', 'you', 'stopped', 'unknown', 'todo']
/** 一覧に並べる順。人の番と、止まっているものを上に置く */
const LIST: State[] = ['you', 'stopped', 'unknown', 'working', 'idle']

/** ワーカーが最後に答えた進捗。答えが来るまでは null */
const progress = atom<Progress[] | null>(null)
const failed = atom(false)
/** 開いたまとまり・タスク・区分（保管先#T番号）。パネルを閉じても覚えておく */
const openIds = atom<Record<string, boolean>>('openIds', {}, { persist: 'plugin' })

let now = () => {}
/** 次の間隔を待たずに読み直す */
export const readNow = () => now()

/**
 * パネルが見えている間だけ読む。進捗のタブを見ている間は READ_MS ごとに、
 * ほかのタブではタスクの一覧が変わったときにだけ読む。どちらも、1 回が終わるまで次を始めない
 */
export function watchProgress(ctx: PanelContext, watching: () => boolean): void {
  let reading = false
  let asked = true
  let readAt = 0
  const next = async () => {
    if (reading || !read(ctx.visible)) return
    if (!asked && !(watching() && Date.now() - readAt >= READ_MS)) return
    reading = true
    asked = false
    try {
      set(progress, await plugin.request('progress.read'))
      set(failed, false)
    } catch {
      set(failed, true)
    }
    reading = false
    readAt = Date.now()
    if (asked) void next()
  }
  now = () => {
    asked = true
    void next()
  }
  const timer = setInterval(() => void next(), TICK_MS)
  ctx.subscriptions.push(plugin.on('progress.changed', now), plugin.on('items.changed', now), { dispose: () => clearInterval(timer) })
  void next()
}

/** タブに出す「完了/全体」。計画のある HQ だけを数える。無ければ空 */
export function planned(): string {
  const tasks = (read(progress) ?? []).flatMap((p) => p.groups)
  return tasks.length > 0 ? `${countOf(tasks, 'done')}/${countOf(tasks)}` : ''
}

const isOpen = (id: string, initial = false) => read(openIds)[id] ?? initial

function idsOf(path: string, tasks: Task[]): string[] {
  return tasks.flatMap((t) => [`${path}#${t.id}`, ...idsOf(path, t.children ?? [])])
}

/** 開閉を控える。もう無いタスクの分は、このときに捨てる */
function toggle(id: string, open: boolean): void {
  const live = new Set((read(progress) ?? []).flatMap((p) => [`${p.path}#loose`, `${p.path}#single`, ...idsOf(p.path, [...p.groups, ...p.loose])]))
  update(openIds, (before) => ({ ...Object.fromEntries(Object.entries(before).filter(([k]) => live.has(k.replace(/:\w+$/, '')))), [id]: open }))
}

function Mark({ state, pad = 'none' }: { state: State; pad?: 'none' | 'sm' }) {
  const { mark, tone } = LOOK[state]
  return (
    <Box width={16} shrink={false} align="center" paddingY={pad}>
      <Text size="xs" weight="semibold" {...(tone ? { tone } : { muted: true })}>
        {mark}
      </Text>
    </Box>
  )
}

const counts = (tasks: Task[]) => ORDER.map((s) => [s, countOf(tasks, s)] as const).filter(([, n]) => n > 0)

const top = (numbers: number[]) => numbers.indexOf(Math.max(...numbers))

/** 件数を、合計がちょうど 100 になる整数の割合にする。Orca の Box は、小数の幅を受けない。1 件でもあれば 1 % は取る */
export function percents(numbers: number[]): number[] {
  const total = numbers.reduce((a, b) => a + b, 0)
  const exact = numbers.map((n) => (n / total) * 100)
  const out = exact.map((x) => Math.max(1, Math.floor(x)))
  // 端数は、切り捨てが大きかったものへ足す。1 % に切り上げて超えた分は、いちばん長いものから引く
  let left = 100 - out.reduce((a, b) => a + b, 0)
  for (; left > 0; left--) out[top(exact.map((x, i) => x - out[i]))]++
  for (; left < 0; left++) out[top(out)]--
  return out
}

/** 件数を長さにした積み上げグラフ */
function Bar({ tasks, height = 8 }: { tasks: Task[]; height?: number }) {
  const found = counts(tasks)
  const widths = percents(found.map(([, n]) => n))
  return (
    <Box direction="row" gap="none" align="stretch" height={height}>
      {found.map(([s], i) => (
        <Box key={s} width={`${widths[i]}%`} border={LOOK[s].tone ?? true} background={s === 'idle' ? 'none' : (LOOK[s].tone ?? 'none')} />
      ))}
    </Box>
  )
}

/** 色と印の説明を兼ねた件数。0 件のものは出さない */
function Legend({ tasks }: { tasks: Task[] }) {
  return (
    <Row gap="md" wrap>
      {counts(tasks).map(([s, n]) => (
        <Row key={s} gap="xs">
          <Mark state={s} />
          <Text size="xs">{`${LOOK[s].label} ${n}`}</Text>
        </Row>
      ))}
    </Row>
  )
}

/** いつの情報か。HQ の記録が古ければ、色と文で知らせる */
function Fresh({ at, stale }: { at: number | null; stale: boolean }) {
  if (at === null) return null
  return stale ? (
    <Callout tone="warning" icon="warning" title={WORDS.stale}>
      <Text size="xs">
        {WORDS.written}
        <RelativeTime at={at} />
      </Text>
    </Callout>
  ) : (
    <Text muted size="xs">
      {WORDS.written}
      <RelativeTime at={at} muted />
    </Text>
  )
}

/** 「作業中 · 本実装 3/7」の形 */
function where(t: Task): string {
  const name = t.doing ?? (t.step === undefined ? '' : t.steps?.[t.step])
  const at = t.step !== undefined && t.steps ? ` ${t.step + 1}/${t.steps.length}` : ''
  return [LOOK[t.state].label, t.note, name ? `${name}${at}${t.age ? WORDS.old(t.age) : ''}` : ''].filter(Boolean).join(' · ')
}

function Steps({ task }: { task: Task }) {
  const stateOf = (i: number): State => (task.step === undefined || i > task.step ? 'todo' : i < task.step ? 'done' : task.state)
  return (
    <Stack gap="none">
      {(task.steps ?? []).map((s, i) => (
        <Row key={i} gap="xs">
          <Mark state={stateOf(i)} />
          <Text size="xs" muted={i !== task.step}>
            {s}
          </Text>
        </Row>
      ))}
    </Stack>
  )
}

/** 描く所へ共通で渡すもの。steps が false なら、段階の一覧を開けない */
type At = { path: string; steps: boolean; onAsk: (key: string) => void }

function Line({ at, task }: { at: At; task: Task }) {
  const id = `${at.path}#${task.id}`
  const { ask } = task
  return (
    <Row gap="none" align="start">
      <Mark state={task.state} pad="sm" />
      <Box grow>
        {task.steps && at.steps ? (
          <Collapsible title={task.title} description={where(task)} open={isOpen(id)} onChange={(o) => toggle(id, o)}>
            <Box paddingX="sm">
              <Steps task={task} />
            </Box>
          </Collapsible>
        ) : (
          <List label={task.title}>
            <ListItem title={task.title} description={where(task)} />
          </List>
        )}
        {ask ? (
          <Box paddingX="sm" align="start">
            <Button size="sm" variant="outline" onPress={() => at.onAsk(`${at.path}#${ask}`)}>
              {WORDS.openAsk}
            </Button>
          </Box>
        ) : null}
      </Box>
    </Row>
  )
}

/** 未着手と完了は、数だけを出して閉じておく */
function Rest({ id, task, state }: { id: string; task: Task; state: State }) {
  const found = (task.children ?? []).filter((t) => !t.children && t.state === state)
  const total = found.length + (task.more?.[state] ?? 0)
  if (total === 0) return null
  const names = found.slice(0, NAMES)
  const key = `${id}:${state}`
  return (
    <Row gap="none" align="start">
      <Mark state={state} pad="sm" />
      <Box grow>
        <Collapsible title={`${LOOK[state].label} ${total} 件`} open={isOpen(key)} onChange={(o) => toggle(key, o)}>
          <Box paddingX="sm" gap="xs">
            {names.map((t) => (
              <Text key={t.id} size="sm" muted>
                {t.title}
              </Text>
            ))}
            {total > names.length ? (
              <Text size="sm" muted>
                {WORDS.rest(total - names.length)}
              </Text>
            ) : null}
          </Box>
        </Collapsible>
      </Box>
    </Row>
  )
}

/** まとまり 1 つ。下にもまとまりがあれば、同じ形でもう 1 段開く。まとまりに入っていないタスクは、1 件だけのまとまりとして出す */
function Fold({ at, task, ratio }: { at: At; task: Task; ratio: boolean }) {
  const id = `${at.path}#${task.id}`
  const children = task.children ?? []
  const ends = children.filter((t) => !t.children)
  const lines = LIST.flatMap((s) => ends.filter((t) => t.state === s))
  const yours = countOf([task], 'you')
  const busy = LIST.some((s) => countOf([task], s) > 0)
  const text = [ratio ? WORDS.ratio(countOf([task]), countOf([task], 'done')) : WORDS.count(countOf([task])), yours > 0 ? `${LOOK.you.label} ${yours}` : ''].filter(Boolean).join(' · ')
  return (
    <Box>
      {ratio ? <Bar tasks={[task]} /> : null}
      <Collapsible title={task.title} description={text} open={isOpen(id, busy)} onChange={(o) => toggle(id, o)}>
        <Stack gap="none">
          {lines.slice(0, NAMES).map((t) => (
            <Line key={t.id} at={at} task={t} />
          ))}
          {lines.length > NAMES ? (
            <Text size="sm" muted>
              {WORDS.rest(lines.length - NAMES)}
            </Text>
          ) : null}
          {children
            .filter((t) => t.children)
            .map((t) => (
              <Row key={t.id} gap="none" align="start">
                <Box width={16} shrink={false} />
                <Box grow paddingY="xs">
                  <Fold at={at} task={t} ratio={ratio} />
                </Box>
              </Row>
            ))}
          {[...LIST.filter((s) => task.more?.[s]), 'todo' as const, 'done' as const].map((s) => (
            <Rest key={s} id={id} task={LIST.includes(s) ? { ...task, children: [] } : task} state={s} />
          ))}
        </Stack>
      </Collapsible>
    </Box>
  )
}

function Project({ value, at }: { value: Progress; at: At }) {
  const { groups, loose } = value
  const plan = groups.length > 0
  // まとまりに入っていないタスクは、まとまりと並べて 1 つの一覧に集める
  const single = groups.filter((t) => !t.children)
  return (
    <Stack gap="md">
      <Stack gap="sm">
        <Row justify="between">
          <Heading level={2}>{value.project}</Heading>
          {plan ? <Text size="xs">{WORDS.ratio(countOf(groups), countOf(groups, 'done'))}</Text> : null}
        </Row>
        {value.failed ? <Text tone="danger">{WORDS.failed}</Text> : null}
        {plan ? <Bar tasks={groups} height={16} /> : value.failed ? null : (
          <Text muted size="xs">
            {WORDS.noPlan}
          </Text>
        )}
        <Legend tasks={plan ? groups : loose} />
        <Fresh at={value.at} stale={value.stale} />
      </Stack>
      {groups
        .filter((t) => t.children)
        .map((t) => (
          <Fold key={t.id} at={at} task={t} ratio />
        ))}
      {single.length > 0 ? <Fold at={at} task={{ id: 'single', title: single.length === groups.length ? 'タスク' : 'そのほかのタスク', state: 'todo', children: single }} ratio /> : null}
      {loose.length > 0 ? <Fold at={at} task={{ id: 'loose', title: plan ? WORDS.loose : WORDS.running, state: 'todo', children: loose }} ratio={false} /> : null}
    </Stack>
  )
}

/** onAsk には、開く依頼の「保管先#ID」を渡す */
export function ProgressView({ onAsk }: { onAsk: At['onAsk'] }) {
  const value = read(progress)
  const active = (value ?? []).flatMap((p) => [...p.groups, ...p.loose])
  const steps = LIST.reduce((n, s) => n + countOf(active, s), 0) <= STEPPED
  const broken = read(failed)
  return (
    <Stack gap="lg">
      {broken ? (
        <Callout tone="danger" icon="error" title={WORDS.failed}>
          {null}
        </Callout>
      ) : null}
      {value === null ? (
        broken ? null : <Text muted>{WORDS.loading}</Text>
      ) : value.length === 0 ? (
        <EmptyState icon="bar-chart-3" title={WORDS.empty} />
      ) : (
        value.map((p) => <Project key={p.path} value={p} at={{ path: p.path, steps, onAsk }} />)
      )}
    </Stack>
  )
}
