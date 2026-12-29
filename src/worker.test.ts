// src/worker.ts の activate(orca) を、テスト用のホストと一時フォルダの台帳で動かす。
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { fit, notice, problem, readQuestions, summary, webUrl } from './ledger'
import { countOf, type Item } from './protocol'
import * as main from './worker'

/** 台帳を 1 つ持つワークスペースを作る。hq を渡すと .hq_to も書く */
function workspace(hq?: string): { root: string; store: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orca-ask-')))
  const store = join(root, '.claude', 'handoff')
  mkdirSync(join(store, 'ledger', 'main'), { recursive: true })
  const item = (id: string, kind: string, extra = '', state = 'open') =>
    writeFileSync(
      join(store, 'ledger', 'main', `${id}.md`),
      `---\nid: ${id}\nkind: ${kind}\nsession: S12\ntitle: ${id} の見出し\nstate: ${state}\n${extra}---\n`
    )
  item('U10', 'U', 'place: local\ncommand: gh pr ready 103\n')
  item('U2', 'U', 'place: host\ncommand: make deploy\n')
  item('merge-103', 'merge', 'target: 103\n')
  item('U1', 'U', '', 'done')
  item('R3', 'R', '', 'wait')
  item('cleanup-S9', 'cleanup')
  if (hq) writeFileSync(join(store, '.hq_to'), `${hq}\n`)
  return { root, store }
}

function host(root: string, storage: Record<string, Record<string, number | string>> = {}, workspaceId?: string) {
  return mockHost({
    storage,
    results: {
      'workspace.readContext': workspaceId ? { workspaceId, branch: 'main', displayName: 'main', terminals: [] } : null,
      'workspace.list': {
        workspaces: [
          { id: 'w1', kind: 'worktree', name: 'main', project: 'myapp', path: root, branch: 'main', hostId: 'local' },
          { id: 'w2', kind: 'worktree', name: 'remote', project: 'other', path: '/nowhere', branch: 'x', hostId: 'ssh:box' }
        ],
        truncated: false
      }
    }
  })
}

test('優先度の無い台帳の依頼と報告を並べ、依頼の件数をステータスバーに出す', async () => {
  const { root, store } = workspace('orca_session_id:abc')
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const snapshot = await worker.request('items.list')
    assert.equal(snapshot.stores.length, 1)
    assert.equal(snapshot.stores[0].path, store)
    assert.equal(snapshot.stores[0].project, 'myapp')
    assert.equal(snapshot.stores[0].hq, 'orca_session_id:abc')
    assert.deepEqual(
      snapshot.stores[0].items.map((i) => i.id),
      // 子が止まっている R3 が先頭で、残りは番号の順
      ['R3', 'merge-103', 'U2', 'U10']
    )
    assert.equal(snapshot.stores[0].items.find((i) => i.id === 'U2')?.host, true)
    assert.equal(snapshot.stores[0].items.find((i) => i.id === 'R3')?.waiting, true)
    const updates = worker.host.callsOf('statusBar.update') as { text: string }[]
    assert.equal(updates.at(-1)?.text, 'Ask & TODO 3')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('隠した項目はステータスバーの件数から外れ、隠すのをやめると戻る', async () => {
  const { root, store } = workspace('orca_session_id:abc')
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const hidden = await worker.request('items.hide', { store, id: 'U2', hidden: true })
    assert.deepEqual(Object.keys(hidden.hidden), [`${store}#U2`])
    let updates = worker.host.callsOf('statusBar.update') as { text: string }[]
    assert.equal(updates.at(-1)?.text, 'Ask & TODO 2')
    const shown = await worker.request('items.hide', { store, id: 'U2', hidden: false })
    assert.deepEqual(shown.hidden, {})
    updates = worker.host.callsOf('statusBar.update') as { text: string }[]
    assert.equal(updates.at(-1)?.text, 'Ask & TODO 3')
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('HQ の宛先が無いときは送らずに理由を返す', async () => {
  const { root, store } = workspace()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const answer = await worker.request('items.send', { store, id: 'U10', action: 'done' })
    assert.equal(answer.ok, false)
    assert.match(answer.message, /HQ の宛先がまだありません/)
    const missing = await worker.request('items.send', { store, id: 'U99', action: 'withdraw' })
    assert.equal(missing.ok, false)
    assert.match(missing.message, /台帳にありません/)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('台帳から消えた項目の印は保存先からも消え、同じ番号の新しい項目に当たらない', async () => {
  const { root, store } = workspace('orca_session_id:abc')
  const worker = await mountWorker(main, { host: host(root, { sent: { [`${store}#U9`]: 1, [`${store}#U10`]: 2 } }) })
  try {
    const snapshot = await worker.request('items.list')
    assert.deepEqual(snapshot.sent, { [`${store}#U10`]: 2 })
    assert.deepEqual(worker.host.data().storage.sent, { [`${store}#U10`]: 2 })
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('依頼の答え方・優先度・URL・選択肢・報告の詳細を読み、優先度の順に並べる', async () => {
  const { root, store } = workspace('orca_session_id:abc')
  const write = (id: string, lines: string, body = '') =>
    writeFileSync(join(store, 'ledger', 'main', `${id}.md`), `---\nid: ${id}\nsession: S1\ntitle: ${id}: 見出し\nstate: open\n${lines}\n---\n${body}`)
  write('U20', 'kind: U\nask: choose\npriority: urgent\nreason: 停止中\nurl: https://example.com/a?b=1: 2\nabout: 説明\nquestions: [{"name":"試作","recommend":"B","options":[{"label":"A"},{"label":"B","text":"表: 小"}]}]')
  write('U21', 'kind: U\nask: approve\npriority: anytime\nreason: 急がない\nurl: file:///etc/hosts')
  write('U22', 'kind: U\nask: approve\npriority: soon\nreason: 次が待機')
  write('R9', 'kind: R\npriority: soon\nreason: 次が待機', '1 行目\n\n---\n\n2 行目\n')
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const { items } = (await worker.request('items.list')).stores[0]
    assert.deepEqual(
      items.map((i) => i.id),
      ['R3', 'U20', 'R9', 'U22', 'merge-103', 'U2', 'U10', 'U21']
    )
    assert.deepEqual(items[1], {
      id: 'U20', kind: 'U', sid: 'S1', title: 'U20: 見出し', host: false, waiting: false, ask: 'choose', priority: 'urgent', reason: '停止中', about: '説明', url: 'https://example.com/a?b=1:%202',
      questions: [{ name: '試作', recommend: 'B', options: [{ label: 'A' }, { label: 'B', text: '表: 小' }] }]
    })
    assert.equal(items.find((i) => i.id === 'U21')?.url, undefined)
    assert.equal(items.find((i) => i.id === 'R9')?.detail, '1 行目\n\n---\n\n2 行目')
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('台帳に依頼が足されたら、見回りを待たずにパネルへ送る', async () => {
  const { root, store } = workspace('orca_session_id:abc')
  const worker = await mountWorker(main, { host: host(root) })
  try {
    await worker.request('items.list')
    const add = () => writeFileSync(join(store, 'ledger', 'main', 'U30.md'), '---\nid: U30\nkind: U\nsession: S1\ntitle: 新しい依頼\nstate: open\n---\n')
    const found = () => JSON.stringify(worker.posts.at(-1) ?? '').includes('新しい依頼')
    const end = Date.now() + 5000
    // 見張りが動き始める前の書き込みは届かないことがあるので、書き直しながら待つ
    while (!found() && Date.now() < end) {
      add()
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    assert.ok(found())
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('答えを、HQ が迷わず読める文にする', () => {
  const item: Item = {
    id: 'U13', kind: 'U', ask: 'choose', sid: 'S41', title: '試作の選択', host: false, waiting: false,
    questions: [{ name: '試作', options: [{ label: 'A' }, { label: 'C' }] }, { name: 'ページ名', options: [{ label: 'ア' }, { label: 'イ' }] }]
  }
  const picks = { 試作: 'C', ページ名: 'ア' }
  assert.equal(notice(item, 'choose', { picks }), 'U13 回答（Orca のパネルから）: 試作 C・ページ名 ア\n「試作の選択」（依頼元 S41）への回答です。')
  assert.equal(summary(item, 'choose', { picks: { 試作: 'C' }, note: ' A の要素も ' }), '試作 C・ページ名 未選択。自由記述: A の要素も')
  assert.equal(notice(item, 'ok'), 'U13 回答（Orca のパネルから）: OK\n「試作の選択」（依頼元 S41）への回答です。')
  assert.equal(notice(item, 'fix', { note: '余白を狭く' }), 'U13 回答（Orca のパネルから）: 修正の依頼。自由記述: 余白を狭く\n「試作の選択」（依頼元 S41）への回答です。')
  assert.equal(notice(item, 'done'), 'U13 完了報告（Orca のパネルから）: 「試作の選択」（依頼元 S41）が済みました。人がパネルの「完了報告」を押しました。')
  assert.equal(notice(item, 'reply', { note: 'それでよい' }), 'U13 返信（Orca のパネルから）: それでよい\n「試作の選択」（依頼元 S41）への返信です。')

  assert.equal(problem(item, 'choose', { picks }), null)
  assert.equal(problem(item, 'choose', { note: '選べない' }), null)
  assert.match(problem(item, 'choose', { picks: { 試作: 'C' } }) ?? '', /すべての項目/)
  assert.match(problem(item, 'choose', { picks: { ...picks, 試作: 'B' } }) ?? '', /選択肢にありません/)
  assert.match(problem(item, 'fix', { note: ' ' }) ?? '', /直してほしい所/)
})

test('複数選んだ答えを「A と C」の形で送り、一緒に選べない組み合わせは断る', () => {
  const questions = readQuestions(
    '[{"name":"カード","multiple":true,"options":[{"label":"A"},{"label":"B"},{"label":"C"},{"label":"全て不採用","exclusive":true}]},{"name":"試作","options":[{"label":"A"},{"label":"C","exclusive":true}]}]'
  )
  // exclusive は、1 つだけ選ぶ項目では意味が無いので読まない
  assert.deepEqual(questions, [
    { name: 'カード', multiple: true, options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }, { label: '全て不採用', exclusive: true }] },
    { name: '試作', options: [{ label: 'A' }, { label: 'C' }] }
  ])
  const item: Item = { id: 'U13', kind: 'U', ask: 'choose', sid: 'S41', title: '試作の選択', host: false, waiting: false, questions }
  assert.equal(summary(item, 'choose', { picks: { カード: ['A', 'C'], 試作: 'C' } }), 'カード A と C・試作 C')
  assert.equal(summary(item, 'choose', { picks: { カード: ['全て不採用'], 試作: 'C' } }), 'カード 全て不採用・試作 C')
  assert.equal(problem(item, 'choose', { picks: { カード: ['A', 'C'], 試作: 'C' } }), null)
  assert.match(problem(item, 'choose', { picks: { カード: [], 試作: 'C' } }) ?? '', /すべての項目/)
  assert.match(problem(item, 'choose', { picks: { カード: ['A', 'Z'], 試作: 'C' } }) ?? '', /「カード Z」は選択肢にありません/)
  assert.match(problem(item, 'choose', { picks: { カード: ['A', '全て不採用'], 試作: 'C' } }) ?? '', /一緒に選べません/)
  assert.match(problem(item, 'choose', { picks: { カード: ['A'], 試作: ['A', 'C'] } }) ?? '', /1 つだけ/)
})

test('http と https のほかの URL と、読めない選択肢を捨てる', () => {
  assert.equal(webUrl('https://example.com/a'), 'https://example.com/a')
  for (const bad of ['javascript:alert(1)', 'file:///etc/hosts', 'example.com', '', undefined]) assert.equal(webUrl(bad), undefined)
  assert.deepEqual(readQuestions('こわれた JSON'), [])
  assert.deepEqual(readQuestions('[{"name":"試作","recommend":"Z","options":["A",{"label":"B"}]},{"name":"無い"},null]'), [{ name: '試作', options: [{ label: 'B' }] }])
})

test('無い欄のキーを持たない。Orca は値が undefined の欄を受けない', async () => {
  const { root } = workspace('orca_session_id:abc')
  const worker = await mountWorker(main, { host: host(root) })
  try {
    for (const item of (await worker.request('items.list')).stores[0].items) {
      for (const [key, value] of Object.entries(item)) assert.notEqual(value, undefined, `${item.id} の ${key}`)
    }
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('子が止まっている報告は、いつでもの優先度が付いていても先頭に並ぶ', async () => {
  const { root, store } = workspace('orca_session_id:abc')
  writeFileSync(join(store, 'ledger', 'main', 'R5.md'), '---\nid: R5\nkind: R\nsession: S1\ntitle: 停止\nstate: wait\npriority: anytime\nreason: 急がない\n---\n')
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const ids = (await worker.request('items.list')).stores[0].items.map((i) => i.id)
    assert.deepEqual(ids.slice(0, 2), ['R3', 'R5'])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

/** orca の CLI の代わりを置いて body を動かす。script は sh で、$log に書いた行を calls() で読める */
async function withCli(root: string, script: string, body: (calls: () => string[]) => Promise<void>): Promise<void> {
  const cli = join(root, 'orca')
  const log = join(root, 'calls.log')
  writeFileSync(log, '')
  writeFileSync(cli, `#!/bin/sh\nlog='${log}'\n${script}\n`)
  chmodSync(cli, 0o755)
  const before = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = cli
  try {
    await body(() => readFileSync(log, 'utf8').split('\n').filter(Boolean))
  } finally {
    if (before === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = before
  }
}

/** 引数を 1 つずつ [ ] で囲んで控え、作ったタブを tab list の答えに足していく CLI */
const TABS = `
line=''; for a in "$@"; do line="$line[$a]"; done; echo "$line" >> "$log"
case "$2" in
  list) echo "{\\"ok\\":true,\\"result\\":{\\"tabs\\":[$(cat "$log.tabs" 2>/dev/null)]}}" ;;
  create) sleep 0.1; printf '{"browserPageId":"p1","url":"%s"}' "$4" > "$log.tabs"; echo '{"ok":true,"result":{"browserPageId":"p1"}}' ;;
  *) echo '{"ok":true,"result":{}}' ;;
esac`

test('ページを前に出ているワークスペースのタブで開き、同じ URL をもう一度押したらそのタブを前に出す', async () => {
  const { root } = workspace('orca_session_id:abc')
  const worker = await mountWorker(main, { host: host(root, {}, 'repo::/tmp/a b') })
  // 日本語は、そろえた形にすると 1000 字を超える
  const url = new URL(`https://example.com/?a=$(id)&b=1;2&q=${'あ'.repeat(120)}`).href
  try {
    await withCli(root, TABS, async (calls) => {
      // 続けて押しても、タブは 1 つしか作らない
      const answers = await Promise.all([worker.request('page.open', { url }), worker.request('page.open', { url })])
      assert.deepEqual(answers, [{ ok: true }, { ok: true }])
      const at = '[--worktree][id:repo::/tmp/a b]'
      assert.deepEqual(calls(), [
        `[tab][list]${at}[--json]`,
        `[tab][create][--url][${url}]${at}[--focus][--json]`,
        `[tab][list]${at}[--json]`,
        `[tab][switch][--page][p1]${at}[--focus][--json]`
      ])
    })
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('前に出ているワークスペースが無ければ、CLI を呼ばずに ok: false を返す', async () => {
  const { root } = workspace('orca_session_id:abc')
  const worker = await mountWorker(main, { host: host(root) })
  try {
    await withCli(root, TABS, async (calls) => {
      assert.deepEqual(await worker.request('page.open', { url: 'https://example.com/' }), { ok: false })
      assert.deepEqual(calls(), [])
    })
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI が断ったら ok: false を返し、http と https のほかは CLI へ渡さない', async () => {
  const { root } = workspace('orca_session_id:abc')
  const url = 'https://example.com/'
  const worker = await mountWorker(main, { host: host(root, {}, 'folder:f1') })
  try {
    await withCli(root, 'echo "$4" >> "$log"; echo \'{"ok":false,"error":{"message":"selector_not_found"}}\'; exit 1', async (calls) => {
      for (const bad of ['file:///etc/hosts', 'javascript:alert(1)', '--help']) assert.deepEqual(await worker.request('page.open', { url: bad }), { ok: false })
      assert.deepEqual(calls(), [])
      assert.deepEqual(await worker.request('page.open', { url }), { ok: false })
      assert.deepEqual(calls(), ['folder:f1'])
    })
    // 開けなかった後も、次は開ける
    await withCli(root, TABS, async () => assert.deepEqual(await worker.request('page.open', { url }), { ok: true }))
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('続けて 2 件に答えても、両方の印が残る', async () => {
  const { root, store } = workspace('orca_session_id:abc')
  // U10 の送信だけを遅らせ、後から送った U2 と書き込みの順を入れ替える
  const slow = 'case "$4" in U10*) sleep 0.3 ;; esac\necho \'{"ok":true}\''
  const worker = await mountWorker(main, { host: host(root) })
  try {
    await withCli(root, slow, async () => {
      const answers = await Promise.all(['U10', 'U2'].map((id) => worker.request('items.send', { store, id, action: 'done' })))
      assert.deepEqual(answers.map((a) => a.ok), [true, true])
      const { sent, answers: texts } = await worker.request('items.list')
      assert.deepEqual(Object.keys(sent).sort(), [`${store}#U10`, `${store}#U2`])
      assert.deepEqual(Object.keys(texts).sort(), [`${store}#U10`, `${store}#U2`])
    })
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('渡せる大きさを超えたら、詳細は省いたと書き、コマンドは途中で切らずに省く', () => {
  const base = { sid: 'S1', title: '見出し', host: false, waiting: false }
  const items: Item[] = [
    { ...base, id: 'R1', kind: 'R', detail: 'a'.repeat(60) },
    { ...base, id: 'R2', kind: 'R', detail: 'b'.repeat(60) },
    { ...base, id: 'U1', kind: 'U', command: 'c'.repeat(50) },
    { ...base, id: 'U2', kind: 'U', command: 'make' }
  ]
  fit(items, 100)
  assert.equal(items[0].detail, 'a'.repeat(60))
  assert.match(items[1].detail ?? '', /省いています/)
  assert.deepEqual([items[2].command, items[2].longCommand], [undefined, true])
  assert.equal(items[3].command, 'make')
})

/** 子を 1 つ持つ保管先。子の作業ツリーは root/tree */
function withTask(state?: string) {
  const { root, store } = workspace('orca_session_id:abc')
  const tree = join(root, 'tree')
  mkdirSync(tree)
  mkdirSync(join(store, 'tasks', 'main'), { recursive: true })
  writeFileSync(join(store, 'S1.md'), `---\ntitle: S1 作業\nsid: S1\nworktree: ${tree}\nsession: orca_session_id:x\n---\n`)
  writeFileSync(join(store, 'tasks', 'main', 'T1.md'), '---\nid: T1\nkind: task\ntitle: 新しいページ\nstate: open\nsessions: S1\n---\n')
  const list = (params?: { includeStatus?: boolean }) => ({
    workspaces: [
      { id: 'w1', kind: 'worktree', name: 'main', project: 'myapp', path: root, branch: 'main', hostId: 'local' },
      { id: 'w2', kind: 'worktree', name: 's1', project: 'myapp', path: tree, branch: 's1', hostId: 'local', ...(params?.includeStatus && state ? { status: { state, unread: false, terminalCount: 1, lastActivityAt: null } } : {}) }
    ],
    truncated: false
  })
  return { root, store, list }
}
const statusCalls = (h: ReturnType<typeof mockHost>) => h.callsOf('workspace.list').filter((p) => (p as { includeStatus?: boolean } | undefined)?.includeStatus).length

test('進捗を求められたときだけ、子の状態を 1 回尋ねる。タスクは依頼と報告に混ざらない', async () => {
  const { root, store, list } = withTask('working')
  const h = mockHost({ results: { 'workspace.list': list } })
  const worker = await mountWorker(main, { host: h })
  try {
    const { stores } = await worker.request('items.list')
    assert.ok(stores[0].items.every((i) => !i.id.startsWith('T')))
    assert.equal(statusCalls(h), 0)
    const [progress] = await worker.request('progress.read')
    assert.equal(statusCalls(h), 1)
    assert.deepEqual([progress.path, progress.project, progress.stale], [store, 'myapp', false])
    assert.deepEqual(progress.groups, [{ id: 'T1', title: '新しいページ', state: 'working' }])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('進捗を読んでも、答えた印と隠した印は消さない', async () => {
  const { root, store, list } = withTask('working')
  // 進捗を読むときだけ、HQ のワークスペースが一覧から抜けている
  const partial = (params?: { includeStatus?: boolean }) => (params?.includeStatus ? { workspaces: [], truncated: false } : list())
  const marks = { sent: { [`${store}#U10`]: 1 }, hidden: { [`${store}#U2`]: 1 } }
  const worker = await mountWorker(main, { host: mockHost({ results: { 'workspace.list': partial }, storage: structuredClone(marks) }) })
  try {
    await worker.request('items.list')
    assert.deepEqual(await worker.request('progress.read'), [])
    const { sent, hidden } = worker.host.data().storage
    assert.deepEqual({ sent, hidden }, marks)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('子の状態を返せない古い Orca では、不明として出す', async () => {
  const { root, list } = withTask()
  const refuse = (params?: { includeStatus?: boolean }) => {
    if (params?.includeStatus) throw hostError('invalid_params')
    return list()
  }
  for (const answer of [refuse, list]) {
    const worker = await mountWorker(main, { host: mockHost({ results: { 'workspace.list': answer } }) })
    try {
      assert.equal((await worker.request('progress.read'))[0].groups[0].state, 'unknown')
    } finally {
      await worker.deactivate()
    }
  }
  rmSync(root, { recursive: true, force: true })
})

test('タスクの一覧が無い HQ では、依頼と報告がこれまでどおり並び、進捗は空になる', async () => {
  const { root } = workspace('orca_session_id:abc')
  const worker = await mountWorker(main, { host: host(root) })
  try {
    assert.equal((await worker.request('items.list')).stores[0].items.length, 4)
    assert.deepEqual(await worker.request('progress.read'), [])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('タスクが書き換わったら、続けて何件書かれても、まとめて知らせる', async () => {
  const { root, store, list } = withTask('done')
  const worker = await mountWorker(main, { host: mockHost({ results: { 'workspace.list': list } }) })
  const told = () => worker.posts.filter((p) => p.event === 'progress.changed').length
  try {
    await worker.request('items.list')
    const add = (n: number) => writeFileSync(join(store, 'tasks', 'main', `T${n}.md`), `---\nid: T${n}\ntitle: 追加\nstate: open\n---\n`)
    // 見張りが動き始める前の書き込みは届かないことがあるので、書き直しながら待つ
    for (const end = Date.now() + 5000; told() === 0 && Date.now() < end; await new Promise((r) => setTimeout(r, 500))) add(2)
    assert.ok(told() > 0)
    await new Promise((r) => setTimeout(r, 500))
    const before = told()
    for (let n = 3; n < 40; n++) add(n)
    await new Promise((r) => setTimeout(r, 1000))
    assert.ok(told() - before >= 1 && told() - before <= 3, String(told() - before))
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('タスクが 150 件あっても、パネルへ渡せる大きさに収まる', async () => {
  const { root, store, list } = withTask('working')
  const steps = JSON.stringify(Array.from({ length: 12 }, (_, i) => `${i}${'段'.repeat(39)}`))
  for (let n = 2; n <= 151; n++) {
    writeFileSync(join(store, 'tasks', 'main', `T${n}.md`), `---\nid: T${n}\ntitle: ${'見出し'.repeat(60)}\nstate: ${n % 3 ? 'open' : 'done'}\nsessions: S1\nsteps: ${steps}\nstep: 0${'段'.repeat(39)}\n---\n`)
  }
  const worker = await mountWorker(main, { host: mockHost({ results: { 'workspace.list': list } }) })
  try {
    const answer = await worker.request('progress.read')
    assert.ok(Buffer.byteLength(JSON.stringify(answer)) < 256 * 1024)
    assert.deepEqual([countOf(answer[0].groups), countOf(answer[0].groups, 'done'), countOf(answer[0].groups, 'working')], [151, 50, 101])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})
