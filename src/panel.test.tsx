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
        { id: 'U3', kind: 'U', sid: 'S12', title: 'PR #103 を Ready にする', command: 'gh pr ready 103', host: true, waiting: false }
      ]
    }
  ],
  sent: {},
  hidden: {}
}

function host(sent: unknown[]) {
  return mockHost({
    requests: {
      'items.list': () => snapshot,
      'items.send': (input) => {
        sent.push(input)
        return { ok: true, message: `${input.id} を HQ へ知らせました` }
      },
      'items.hide': () => snapshot
    }
  })
}

test('依頼を 1 行ずつ並べ、行の右のボタンで完了報告を頼む', async () => {
  const sent: unknown[] = []
  const view = await mount(panel, { host: host(sent) })
  assert.ok(view.find({ text: /U3 PR #103 を Ready にする/ }))
  assert.ok(view.find({ label: 'myapp' }))
  // コマンドは「…」で開くまで出ない
  assert.equal(view.find({ text: 'gh pr ready 103' }), null)
  // 報告は切り替えるまで出ない
  assert.equal(view.find({ text: /空状態の文言/ }), null)

  await view.press({ label: panel.WORDS.done })
  assert.deepEqual(sent, [{ store, id: 'U3', action: 'done' }])
  assert.ok(view.find({ text: /U3 を HQ へ知らせました/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('「…」でコマンドと依頼元を開き、取り下げを頼む', async () => {
  const sent: unknown[] = []
  const view = await mount(panel, { host: host(sent) })
  await view.press({ label: panel.WORDS.more })
  assert.ok(view.find({ text: 'gh pr ready 103' }))
  assert.ok(view.find({ text: /依頼元 S12 · 別の環境で打つコマンド/ }))
  await view.press({ text: panel.WORDS.withdraw })
  assert.deepEqual(sent, [{ store, id: 'U3', action: 'withdraw' }])
  await view.unmount()
})

test('報告を切り替えて出し、詳細を頼む。送った依頼は送信済みと出る', async () => {
  const sent: unknown[] = []
  const view = await mount(panel, { host: host(sent) })
  await view.toggle({ label: panel.WORDS.showReports })
  assert.ok(view.find({ text: /空状態の文言/ }))
  assert.ok(view.find({ text: panel.WORDS.waiting }))
  await view.press({ label: panel.WORDS.detail })
  assert.deepEqual(sent, [{ store, id: 'R7', action: 'detail' }])

  await view.post('items.changed', { ...snapshot, sent: { [`${store}#U3`]: 1 } })
  assert.ok(view.find({ text: panel.WORDS.sent }))
  assert.equal(view.find({ label: panel.WORDS.done }), null)
  await view.unmount()
})

test('何も無ければそう出す', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'items.list': () => ({ stores: [], sent: {}, hidden: {} }) } }) })
  assert.ok(view.find({ text: panel.WORDS.empty }))
  await view.unmount()
})
