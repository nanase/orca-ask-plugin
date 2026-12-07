// `orca plugin test .` が、Orca と同じ実行環境と確かめを使って Node で走らせる。
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { Snapshot } from './protocol'

const store = '/repo/.claude/handoff'
const snapshot: Snapshot = {
  stores: [
    {
      path: store,
      project: 'myapp',
      hq: 'orca_session_id:abc',
      items: [
        { id: 'R7', kind: 'R', sid: 'S11', title: '空状態の文言がデザインに無い', host: false, waiting: true },
        { id: 'U3', kind: 'U', sid: 'S12', title: 'PR #103 を Ready にする', command: 'gh pr ready 103', host: false, waiting: false }
      ]
    }
  ],
  sent: {},
  hidden: {}
}

test('依頼を並べ、完了報告と取り下げをワーカーへ頼む。報告は切り替えで出る', async () => {
  const sent: unknown[] = []
  const host = mockHost({
    requests: {
      'items.list': () => snapshot,
      'items.send': (input) => {
        sent.push(input)
        return { ok: true, message: `${input.id} を HQ へ知らせました` }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'gh pr ready 103' }))
  assert.equal(view.find({ text: /空状態の文言/ }), null)

  await view.press({ text: panel.WORDS.done })
  await view.press({ text: panel.WORDS.withdraw })
  assert.deepEqual(sent, [
    { store, id: 'U3', action: 'done' },
    { store, id: 'U3', action: 'withdraw' }
  ])

  await view.toggle({ label: panel.WORDS.showReports })
  assert.ok(view.find({ text: /空状態の文言/ }))
  assert.ok(view.find({ text: panel.WORDS.waiting }))
  await view.press({ text: panel.WORDS.detail })
  assert.deepEqual(sent.at(-1), { store, id: 'R7', action: 'detail' })

  // 送ったものはワーカーが送信済みとして返す
  await view.post('items.changed', { ...snapshot, sent: { [`${store}#U3`]: 1 } })
  assert.ok(view.findAll({ text: panel.WORDS.sent }).length > 0)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('何も無ければそう出す', async () => {
  const host = mockHost({ requests: { 'items.list': () => ({ stores: [], sent: {}, hidden: {} }) } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: panel.WORDS.empty }))
  await view.unmount()
})
