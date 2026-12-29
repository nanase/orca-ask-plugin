// タスクの一覧とハンドオフを一時フォルダに書き、進捗の組み立てを確かめる。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { readItems } from './ledger'
import { countOf, type Progress, type State, type Task } from './protocol'
import { fitProgress, readProgress, type ChildStatus } from './tasks'

const lines = (fields: Record<string, string>) => `---\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}\n`).join('')}---\n`

/** 一時の保管先。子の作業ツリーのパスは S 番号と同じ名前にする */
function place() {
  const store = realpathSync(mkdtempSync(join(tmpdir(), 'orca-tasks-')))
  const status: Record<string, ChildStatus> = {}
  const put = (path: string, text: string) => {
    mkdirSync(join(store, path, '..'), { recursive: true })
    writeFileSync(join(store, path), text)
  }
  return {
    store,
    put,
    task: (id: string, fields: Record<string, string> = {}, book = 'main') => put(`tasks/${book}/${id}.md`, lines({ id, kind: 'task', title: `${id} の見出し`, state: 'open', ...fields })),
    /** state を渡さない子は、まだ起動していない */
    child: (sid: string, state?: ChildStatus) => {
      const worktree = join(store, 'trees', sid)
      if (state && state !== 'gone') mkdirSync(worktree, { recursive: true })
      if (state) status[worktree] = state
      put(`${sid}.md`, lines({ title: `${sid} ${sid} の作業`, sid, ...(state ? { worktree, session: 'orca_session_id:x' } : {}) }))
    },
    ask: (id: string, fields: Record<string, string>) => put(`ledger/main/${id}.md`, lines({ id, kind: 'U', title: `${id} の見出し`, state: 'open', ...fields })),
    read: (answered: string[] = [], now?: number) => readProgress(store, readItems(store), (i) => answered.includes(i.id), (w) => status[w] ?? 'unknown', now),
    end: () => rmSync(store, { recursive: true, force: true })
  }
}

const find = (tasks: Task[], id: string): Task | undefined => tasks.flatMap((t) => [t, ...(t.children ?? [])]).find((t) => t.id === id) ?? tasks.map((t) => find(t.children ?? [], id)).find(Boolean)

/** どの段でも、件数が下の段の合計と同じか */
function sums(tasks: Task[]): void {
  for (const t of tasks) {
    if (!t.children) continue
    const more = Object.values(t.more ?? {}).reduce((a, b) => a + b, 0)
    assert.equal(countOf([t]), t.children.reduce((n, c) => n + countOf([c]), 0) + more)
    sums(t.children)
  }
}

test('状態は、完了・あなたの番・停止・作業中・待機中・未着手の順に決まる', () => {
  const p = place()
  try {
    const cases: [string, State, ChildStatus[], { ask?: Record<string, string>; task?: Record<string, string> }?][] = [
      ['完了は、子が動いていても完了', 'done', ['working'], { task: { state: 'done' }, ask: { priority: 'urgent' } }],
      ['承認待ちの子がいれば、ほかの子が動いていてもあなたの番', 'you', ['working', 'permission']],
      ['答えを待つ依頼があり、子が待っている', 'you', ['done'], { ask: { priority: 'urgent' } }],
      ['優先度の無い依頼でも、あなたの番', 'you', ['active'], { ask: {} }],
      ['依頼があれば、子が止まっていてもあなたの番', 'you', ['inactive'], { ask: { priority: 'soon' } }],
      ['依頼があっても、子が動いていれば作業中', 'working', ['working'], { ask: { priority: 'soon' } }],
      ['いつでもよい依頼では、あなたの番にしない', 'idle', ['done'], { ask: { priority: 'anytime' } }],
      ['止まっていない報告では、あなたの番にしない', 'idle', ['done'], { ask: { kind: 'R' } }],
      ['子が止まっている報告は、あなたの番', 'you', ['done'], { ask: { kind: 'R', state: 'wait' } }],
      ['止まった子がいれば、ほかの子が動いていても停止', 'stopped', ['working', 'inactive']],
      ['作業ツリーが無い', 'stopped', ['gone']],
      ['作業中と待機中がいれば作業中', 'working', ['done', 'working']],
      ['作業を終えて待っている', 'idle', ['done']],
      ['チャットは開いているが動いていない', 'idle', ['active']],
      ['状態を尋ねられない', 'unknown', ['unknown']],
      ['担当がいない', 'todo', []]
    ]
    cases.forEach(([, , kids, more], i) => {
      const sids = kids.map((_, k) => `S${i * 10 + k + 1}`)
      kids.forEach((state, k) => p.child(sids[k], state))
      p.task(`T${i + 1}`, { ...(sids.length > 0 ? { sessions: sids.join(' ') } : {}), ...more?.task })
      if (more?.ask) p.ask(`U${i + 1}`, { session: sids[0], ...more.ask })
    })
    const { groups } = p.read()
    cases.forEach(([name, want], i) => assert.equal(find(groups, `T${i + 1}`)?.state, want, name))
    assert.equal(find(groups, 'T2')?.note, '子の画面で承認待ち')
    assert.equal(find(groups, 'T11')?.note, '作業ツリーなし')
    // 作業中でも、結び付く依頼へは移れる。すべての項目に undefined の欄が無い
    assert.equal(find(groups, 'T6')?.ask, 'U6')
    assert.deepEqual(JSON.parse(JSON.stringify(groups)), groups)
  } finally {
    p.end()
  }
})

test('答えた依頼と隠した依頼は、あなたの番から外す', () => {
  const p = place()
  try {
    p.child('S1', 'done')
    p.task('T1', { sessions: 'S1' })
    p.ask('U1', { session: 'S1' })
    assert.equal(p.read().groups[0].state, 'you')
    assert.deepEqual([p.read(['U1']).groups[0].state, p.read(['U1']).groups[0].ask], ['idle', undefined])
  } finally {
    p.end()
  }
})

test('依頼は、書かれたタスクだけに結び付ける。書かれていなければ依頼元の子で決める', () => {
  const p = place()
  try {
    p.child('S1', 'done')
    p.child('S2', 'done')
    p.task('T1', { sessions: 'S1' })
    p.task('T2', { sessions: 'S1' })
    p.task('T3', { sessions: 'S2' })
    p.ask('U1', { session: 'S1', task: 'T2' })
    p.ask('U2', { session: 'S2' })
    assert.deepEqual(p.read().groups.map((t) => [t.state, t.ask]), [['idle', undefined], ['you', 'U1'], ['you', 'U2']])
  } finally {
    p.end()
  }
})

test('起動していない子は未着手、片付いた子は停止にする', () => {
  const p = place()
  try {
    p.child('S1')
    p.child('S3', 'working')
    p.task('T1', { sessions: 'S1' }) // 待ち行列
    p.task('T2', { sessions: 'S2' }) // 番号を取っただけで、ハンドオフがまだ無い
    p.task('T3', { sessions: 'S4', ended: 'S4', step: '本実装' }) // 片付けたが完了にしていない
    p.task('T4', { sessions: 'S3 S4', ended: 'S4' }) // 引き継いだ子が動いている
    p.task('T5', { sessions: 'S5', step: '本実装' }) // 記録の無いまま片付いた
    assert.deepEqual(p.read().groups.map((t) => t.state), ['todo', 'todo', 'stopped', 'working', 'stopped'])
    assert.equal(p.read().groups[2].note, '担当の子がいない')
  } finally {
    p.end()
  }
})

test('入れ子 3 段の件数が合計と合い、段階は上から引き継ぐ。取り消したものは数えない', () => {
  const p = place()
  try {
    p.child('S1', 'working')
    p.child('S2', 'done')
    p.task('T1', { steps: '["案","本実装","PR"]' })
    p.task('T2', { parent: 'T1' })
    p.task('T3', { parent: 'T2', sessions: 'S1', step: '本実装', stepped: String(Date.now() / 1000 - 3 * 3600) })
    p.task('T10', { parent: 'T2', state: 'done' })
    p.task('T4', { parent: 'T2' })
    p.task('T5', { parent: 'T1', sessions: 'S2', step: '測定の 2 回目' })
    p.task('T6', { parent: 'T1', state: 'drop' })
    p.task('T7', { state: 'drop' })
    p.task('T8', { parent: 'T7' })
    p.task('T9', { parent: 'T9' })
    const { groups } = p.read()
    assert.deepEqual(groups.map((t) => t.id), ['T1', 'T9'])
    // 番号の順に並ぶ。T10 は T4 より後
    assert.deepEqual(groups[0].children?.[0].children?.map((t) => t.id), ['T3', 'T4', 'T10'])
    assert.deepEqual([countOf(groups), countOf(groups, 'done'), countOf(groups, 'working'), countOf(groups, 'todo')], [5, 1, 1, 2])
    sums(groups)
    assert.deepEqual(find(groups, 'T3'), { id: 'T3', title: 'T3 の見出し', state: 'working', steps: ['案', '本実装', 'PR'], step: 1, age: 3 })
    // 段階に無い言葉は、書かれたまま出す
    assert.deepEqual([find(groups, 'T5')?.step, find(groups, 'T5')?.doing], [undefined, '測定の 2 回目'])
  } finally {
    p.end()
  }
})

test('壊れた記録や知らない欄があっても、ほかのタスクは消えない', () => {
  const p = place()
  try {
    p.task('T1', { steps: '["壊れた', color: 'red' })
    p.task('T2', { parent: 'T99', steps: '{"a":1}', state: 'paused' })
    // 親が輪になっているもの
    p.task('T3', { parent: 'T4' })
    p.task('T4', { parent: 'T3' })
    p.task('T5', { parent: 'T4' })
    p.task('T1', { title: '別の台帳の同じ番号' }, 'other')
    p.put('tasks/main/T6.md', 'frontmatter が無い')
    p.put('tasks/main/T7.md', '')
    p.put('tasks/main/memo.md', lines({ id: 'T8', title: '名前が番号でない' }))
    p.put('tasks/README.md', '台帳でないファイル')
    mkdirSync(join(p.store, 'tasks', 'main', 'T9.md'))
    writeFileSync(join(p.store, 'tasks', 'main', 'T10.md'), Buffer.concat([Buffer.from('---\nid: T10\ntitle: 文字の壊れ '), Buffer.from([0xff, 0xfe]), Buffer.from('\n---\n')]))
    p.put('notes-S1.md', lines({ title: '覚え書き' }))
    p.put('S5.md', '壊れたハンドオフ')
    const { groups, loose } = p.read()
    assert.deepEqual(groups.map((t) => t.id), ['T1', 'T2', 'T3', 'T4', 'T10'])
    assert.equal(countOf(groups), 5)
    assert.deepEqual(loose, [])
    sums(groups)
  } finally {
    p.end()
  }
})

test('深すぎる入れ子は、6 段目に平らに並べる', () => {
  const p = place()
  try {
    for (let i = 1; i <= 12; i++) p.task(`T${i}`, i > 1 ? { parent: `T${i - 1}` } : {})
    p.task('T13', { parent: 'T9' })
    const { groups } = p.read()
    const depth = (tasks: Task[]): number => (tasks.length === 0 ? 0 : 1 + Math.max(...tasks.map((t) => depth(t.children ?? []))))
    assert.equal(depth(groups), 6)
    assert.equal(countOf(groups), 2)
  } finally {
    p.end()
  }
})

test('計画に無い子を分けて出し、まだ起動していない子は出さない', () => {
  const p = place()
  try {
    p.child('S1', 'working')
    p.child('S2', 'done')
    p.child('S3')
    p.child('S4', 'done')
    p.ask('U1', { session: 'S2' })
    p.task('T1', { sessions: 'S4', state: 'done' })
    assert.deepEqual(p.read().loose, [
      { id: 'S1', title: 'S1 の作業', state: 'working' },
      { id: 'S2', title: 'S2 の作業', state: 'you', ask: 'U1' }
    ])
  } finally {
    p.end()
  }
})

test('取り消したタスクの子がまだ動いていれば、計画に無い子として出す', () => {
  const p = place()
  try {
    p.child('S1', 'working')
    p.child('S2', 'done')
    p.task('T1', { state: 'drop', sessions: 'S1' })
    p.task('T2', { state: 'drop' })
    p.task('T3', { parent: 'T2', sessions: 'S2' })
    p.ask('U1', { session: 'S2', task: 'T3' })
    assert.deepEqual(p.read().groups, [])
    assert.deepEqual(p.read().loose.map((t) => [t.id, t.state, t.ask]), [['S1', 'working', undefined], ['S2', 'you', 'U1']])
  } finally {
    p.end()
  }
})

test('HQ の記録が 2 時間途切れたら知らせる。すべて終わっていれば知らせない', () => {
  const p = place()
  try {
    p.task('T1')
    const at = p.read().at ?? 0
    assert.ok(Math.abs(Date.now() - at) < 10_000)
    assert.equal(p.read([], at + 119 * 60_000).stale, false)
    assert.equal(p.read([], at + 121 * 60_000).stale, true)
    p.task('T1', { state: 'done' })
    assert.equal(p.read([], at + 121 * 60_000).stale, false)
    // 台帳の依頼へ書いた時刻も、HQ の記録に数える
    p.ask('U1', { session: '-' })
    const later = new Date(at + 3600_000)
    utimesSync(join(p.store, 'ledger', 'main', 'U1.md'), later, later)
    assert.equal(p.read().at, later.getTime())
  } finally {
    p.end()
  }
})

test('大きさを超えたら、完了・未着手の順に名前を省く。件数は変わらない', () => {
  const make = (id: string, state: State): Task => ({ id, title: 'あ'.repeat(200), state, ...(state === 'working' ? { steps: ['案', '本実装'], step: 1 } : {}) })
  const states: State[] = ['done', 'done', 'todo', 'working', 'you']
  const project = (n: number): Progress => ({
    path: '/repo', project: 'site', loose: [make('S1', 'working')], at: 1, stale: false,
    groups: [
      { id: 'T1', title: 'まとまり', state: 'todo', children: Array.from({ length: n }, (_, i) => make(`T${i + 10}`, states[i % 5])) },
      make('T2', 'done')
    ]
  })
  const size = (value: Progress[]) => Buffer.byteLength(JSON.stringify(value))
  const small = project(100)
  assert.equal(fitProgress([small])[0], small)
  for (const n of [350, 500, 2000]) {
    const before = [project(n)]
    const after = fitProgress(before)
    assert.ok(size(after) <= 200_000, `${n} 件で ${size(after)} バイト`)
    for (const s of [undefined, 'done', 'todo', 'working', 'you', 'idle'] as const) assert.equal(countOf(after[0].groups, s), countOf(before[0].groups, s), `${n} 件の ${s}`)
    sums(after[0].groups)
    // 名前のあるものが残っている間は、人の番を残す
    if (n <= 500) assert.equal(find(after[0].groups, 'T14')?.state, 'you')
    if (n === 350) assert.equal(find(after[0].groups, 'T10'), undefined)
  }
  // まとまりだけで大きいとき
  const wide: Progress = { ...project(0), groups: Array.from({ length: 800 }, (_, i) => ({ id: `T${i}`, title: 'あ'.repeat(200), state: 'todo', children: [make(`T${i + 1000}`, 'working')] })) }
  const cut = fitProgress([wide])
  assert.equal(cut[0].groups.length, 1)
  assert.ok(size(cut) <= 200_000)
  assert.equal(countOf(cut[0].groups, 'working'), 800)
})
