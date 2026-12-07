// src/worker.ts の activate(orca) を、テスト用のホストと一時フォルダの台帳で動かす。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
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

function host(root: string, storage: Record<string, Record<string, number>> = {}) {
  return mockHost({
    storage,
    results: {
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

test('台帳の未解決の依頼と報告を番号順に並べ、依頼の件数をステータスバーに出す', async () => {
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
      ['merge-103', 'R3', 'U2', 'U10']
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
