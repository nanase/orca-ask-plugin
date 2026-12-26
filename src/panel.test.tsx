// `orca plugin test .` が、Orca と同じ実行環境と確かめを使って Node で走らせる。
import { assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import type { Snapshot } from './protocol'
import { APP, PICKS, sample, SITE } from './sample'

const { WORDS } = panel

/** 送った中身を sent に、タブで開いた URL を pages に控えるホスト。answer は items.send の返事 */
function host(sent: unknown[], snapshot: Snapshot = sample, answer = { ok: true, message: '知らせました' }, pages: string[] = [], opens: () => boolean = () => true, outside: () => boolean = () => true) {
  return mockHost({
    results: { 'shell.openExternal': () => ({ opened: outside() }) },
    requests: {
      'items.list': () => snapshot,
      'items.send': (input) => {
        sent.push(input)
        return answer
      },
      'items.hide': (input) => {
        sent.push(input)
        return snapshot
      },
      'page.open': ({ url }) => {
        pages.push(url)
        return { ok: opens() }
      }
    }
  })
}

/** 例外・Orca が断る描画や呼び出しが無いことを確かめて閉じる */
async function close(view: TestPanel) {
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
}

const open = (view: TestPanel, title: RegExp) => view.press({ role: 'button', text: title })

test('一覧に優先度と理由、急ぎの件数を出し、ページを直に開ける', async () => {
  const pages: string[] = []
  const h = host([], sample, undefined, pages)
  const view = await mount(panel, { host: h })
  assert.ok(view.find({ text: /U13 試作とページ名などの選択/ }))
  assert.ok(view.find({ text: 'S41 が答えを待って停止' }))
  assert.ok(view.find({ text: '急ぎ' }))
  assert.ok(view.find({ text: '早めに' }))
  assert.ok(view.find({ text: 'いつでも' }))
  assert.ok(view.find({ text: /3 件 · 急ぎ 2 件/ }))
  assert.ok(view.find({ text: /5 件 · 急ぎ 1 件/ }))
  await view.press({ label: 'PR を開く' })
  assert.deepEqual(pages, ['https://github.com/example/myapp/pull/103'])
  assert.deepEqual(h.callsOf('shell.openExternal'), [])
  await view.toggle({ label: WORDS.showReports })
  assert.equal(view.find({ text: /空状態の文言/ }), null)
  await close(view)
})

test('案の選択は、全部選ぶまで送れない。選んだものと自由記述を一緒に送る', async () => {
  const sent: unknown[] = []
  const pages: string[] = []
  const h = host(sent, sample, undefined, pages)
  const view = await mount(panel, { host: h })
  await open(view, /U13/)
  await view.press({ text: '確認ページを開く' })
  assert.deepEqual(pages, ['https://example.com/compare'])
  assert.deepEqual(h.callsOf('shell.openExternal'), [])
  await view.press({ label: WORDS.openOutside })
  assert.deepEqual(h.callsOf('shell.openExternal'), [{ url: 'https://example.com/compare' }])
  // 文を選ぶ項目は、押す前から全部の文が読める
  for (const text of ['道具の一覧', '道具箱', 'すべての道具']) assert.ok(JSON.stringify(view.tree()).includes(text), text)
  // おすすめは印だけで、最初は何も選ばれていない
  assert.equal(view.valueOf({ label: 'ページ名' }), '')
  assert.ok(view.find({ text: 'おすすめ C' }))
  assert.equal(view.find({ text: WORDS.choose, role: 'button' })?.disabled, true)

  await view.press({ role: 'button', text: '全て不採用' })
  await view.press({ role: 'button', text: 'C' })
  await view.select({ label: 'ページ名' }, 'ア')
  await view.select({ label: '説明文' }, '1')
  assert.equal(view.find({ text: WORDS.choose, role: 'button' })?.disabled, true)
  // 複数選べる項目は、選んだ順でなく選択肢の順にそろえる
  await view.toggle({ label: 'C' })
  await view.toggle({ label: 'A' })
  assert.equal(view.find({ text: WORDS.choose, role: 'button' })?.disabled, false)
  await view.type({ label: WORDS.note }, 'A の要素も')
  await view.press({ text: WORDS.choose })
  assert.deepEqual(sent, [{ store: SITE, id: 'U13', action: 'choose', reply: { picks: PICKS, note: 'A の要素も' } }])
  // 送り終えた書きかけは残さない
  assert.deepEqual(view.persisted.plugin.drafts, {})

  const key = `${SITE}#U13`
  await view.post('items.changed', { ...sample, sent: { [key]: 1 }, answers: { [key]: '試作 C・カード B' } })
  assert.ok(view.find({ text: /試作 C・カード B/ }))
  assert.equal(view.find({ text: WORDS.choose }), null)
  // 尋ね直されたときのために、送った後でも答え直せる
  await view.press({ text: WORDS.again })
  assert.ok(view.find({ text: WORDS.choose }))
  await view.press({ text: WORDS.back })
  assert.ok(view.find({ text: /3 件 · 急ぎ 1 件/ }))
  await close(view)
})

test('Orca のタブで開けなければ知らせて、外のブラウザで開くボタンを出す', async () => {
  let works = false
  let agreed = false
  const h = host([], sample, undefined, [], () => works, () => agreed)
  const view = await mount(panel, { host: h })
  const failed = () => view.find({ type: 'Callout', text: new RegExp(WORDS.openFailed) })
  await view.press({ label: 'PR を開く' })
  assert.ok(failed())
  // Orca の確認で取り消したら、もう一度押せるように残す
  await view.press({ text: WORDS.openOutside })
  assert.ok(failed())
  agreed = true
  await view.press({ text: WORDS.openOutside })
  assert.deepEqual(h.callsOf('shell.openExternal').at(-1), { url: 'https://github.com/example/myapp/pull/103' })
  assert.equal(failed(), null)

  await open(view, /U12/)
  assert.equal(failed(), null)
  await view.press({ text: '確認ページを開く' })
  assert.ok(failed())
  works = true
  await view.press({ text: '確認ページを開く' })
  assert.equal(failed(), null)
  await close(view)
})

test('複数選べる項目では、ほかと一緒に選べない選択肢が残りを外す', async () => {
  const sent: unknown[] = []
  const view = await mount(panel, { host: host(sent) })
  await open(view, /U13/)
  const on = () => ['A', 'B（おすすめ）', 'C', '全て不採用'].filter((label) => view.valueOf({ label, type: 'Checkbox' }))
  await view.toggle({ label: 'A' })
  await view.toggle({ label: 'B（おすすめ）' })
  assert.deepEqual(on(), ['A', 'B（おすすめ）'])
  await view.toggle({ label: '全て不採用' })
  assert.deepEqual(on(), ['全て不採用'])
  await view.toggle({ label: 'C' })
  assert.deepEqual(on(), ['C'])
  // 全部外したら、選んでいないものとして送る
  await view.toggle({ label: 'C' })
  await view.type({ label: WORDS.note }, 'どれも合わない')
  await view.press({ text: WORDS.choose })
  assert.deepEqual(sent, [{ store: SITE, id: 'U13', action: 'choose', reply: { picks: {}, note: 'どれも合わない' } }])
  await close(view)
})

test('選んだボタンは、色のほかにチェックの印でも分かる', async () => {
  const view = await mount(panel, { host: host([]) })
  await open(view, /U13/)
  const icon = (text: string) => view.find({ role: 'button', text })?.props.icon
  assert.equal(icon('C'), 'star')
  await view.press({ role: 'button', text: 'A' })
  assert.deepEqual([icon('A'), icon('C')], ['check', 'star'])
  await view.press({ role: 'button', text: 'C' })
  assert.deepEqual([icon('A'), icon('C')], [undefined, 'check'])
  // おすすめの印は、選んだ後も項目名の横に残る
  assert.ok(view.find({ text: 'おすすめ C' }))
  await close(view)
})

test('入力欄へは初めの文だけを渡し、打っている間は値を書き戻さない', async () => {
  const view = await mount(panel, { host: host([]) })
  await open(view, /U13/)
  await view.type({ label: WORDS.note }, '見出し')
  const field = view.find({ label: WORDS.note })
  // value があると、遅れて届いた古い文を Orca が入力欄へ戻し、日本語の変換が途中で確定する
  assert.equal(field?.props.value, undefined)
  await view.press({ text: WORDS.back })
  await open(view, /U13/)
  assert.equal(view.valueOf({ label: WORDS.note }), '見出し')
  await close(view)
})

test('送っている間は書き足せず、送り終えたら書きかけを消す', async () => {
  let finish = (_answer: { ok: boolean; message: string }) => {}
  const h = mockHost({ requests: { 'items.list': () => sample, 'items.send': () => new Promise<{ ok: boolean; message: string }>((resolve) => (finish = resolve)) } })
  const view = await mount(panel, { host: h })
  await open(view, /U13/)
  await view.type({ label: WORDS.note }, '答え')
  const pressed = view.press({ text: WORDS.choose })
  await new Promise((resolve) => setTimeout(resolve, 50))
  const off = () => [view.find({ label: WORDS.note }), view.find({ label: 'A', type: 'Checkbox' }), view.find({ label: 'ページ名' }), view.find({ role: 'button', text: '全て不採用' })].map((x) => x?.disabled)
  assert.deepEqual(off(), [true, true, true, true])
  finish({ ok: true, message: '' })
  await pressed
  assert.deepEqual(off(), [false, false, false, false])
  assert.deepEqual(view.persisted.plugin.drafts, {})
  await close(view)
})

test('2 件を重ねて送っても、片方の終わりがもう片方の画面を変えない', async () => {
  const finish: Record<string, (answer: { ok: boolean; message: string }) => void> = {}
  const again = `${SITE}#U14`
  const snapshot = { ...sample, sent: { [again]: 1 }, answers: { [again]: '説明文 1' } }
  const h = mockHost({ requests: { 'items.list': () => snapshot, 'items.send': ({ id }) => new Promise<{ ok: boolean; message: string }>((resolve) => (finish[id] = resolve)) } })
  const view = await mount(panel, { host: h })
  // 操作は、送信の返事がすべて届くまで終わらない。返事を待たずに次へ進む。その間は 1 操作につき 1 文字しか入らない
  const acts: Promise<unknown>[] = []
  const go = async (act: Promise<unknown>) => {
    acts.push(act)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  await open(view, /U12/)
  await go(view.press({ text: WORDS.ok }))
  await go(view.press({ text: WORDS.back }))
  await go(open(view, /U14/))
  await go(view.press({ text: WORDS.again }))
  await go(view.type({ label: WORDS.note }, '別'))
  await go(view.press({ text: WORDS.choose }))
  finish.U12({ ok: false, message: '届きません' })
  await go(view.settled())
  // U12 が終わっても、U14 はまだ送信中のまま
  assert.ok(JSON.stringify(view.tree()).includes('U12 の送信の失敗'))
  assert.equal(view.find({ label: WORDS.note })?.disabled, true)
  finish.U14({ ok: true, message: '' })
  await Promise.all(acts)
  assert.deepEqual(h.callsOf('plugin.request').filter((x) => JSON.stringify(x).includes('別')).length, 1)
  assert.equal(view.find({ label: WORDS.note }), null)
  await close(view)
})

test('報告の詳細を尋ねている間も、返信を書ける', async () => {
  const h = mockHost({ requests: { 'items.list': () => sample, 'items.send': () => new Promise<{ ok: boolean; message: string }>((resolve) => setTimeout(() => resolve({ ok: true, message: '' }), 150)) } })
  const view = await mount(panel, { host: h })
  await open(view, /R7/)
  const pressed = view.press({ text: WORDS.detail })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(view.find({ label: WORDS.reply })?.disabled, false)
  assert.equal(view.find({ text: WORDS.seen, role: 'button' })?.disabled, true)
  await pressed
  await close(view)
})

test('後からほかと一緒に選べなくなった選択肢は、書きかけの組み合わせから外す', async () => {
  const key = `${SITE}#U13`
  const persisted = { plugin: { opened: key, drafts: { [key]: { title: '試作とページ名などの選択', picks: { カード: ['A', '全て不採用'] } } } } }
  const view = await mount(panel, { host: host([]), persisted })
  assert.equal(view.valueOf({ label: 'A', type: 'Checkbox' }), true)
  assert.equal(view.valueOf({ label: '全て不採用', type: 'Checkbox' }), false)
  await close(view)
})

test('自由記述だけでも案の選択に答えられる', async () => {
  const sent: unknown[] = []
  const view = await mount(panel, { host: host(sent) })
  await open(view, /U14/)
  await view.type({ label: WORDS.note }, 'どちらも長いので短く')
  await view.press({ text: WORDS.choose })
  assert.deepEqual(sent, [{ store: SITE, id: 'U14', action: 'choose', reply: { picks: {}, note: 'どちらも長いので短く' } }])
  await close(view)
})

test('画面の承認は、OK か、直してほしい所を書いた修正の依頼で答える', async () => {
  const sent: unknown[] = []
  const view = await mount(panel, { host: host(sent) })
  await open(view, /U12/)
  await view.press({ text: WORDS.ok })
  await view.press({ text: WORDS.fix })
  assert.equal(view.find({ text: WORDS.fixSend, role: 'button' })?.disabled, true)
  await view.type({ label: WORDS.fixNote }, '余白を狭く')
  await view.press({ text: WORDS.fixSend })
  assert.deepEqual(sent, [
    { store: SITE, id: 'U12', action: 'ok' },
    { store: SITE, id: 'U12', action: 'fix', reply: { note: '余白を狭く' } }
  ])
  await close(view)
})

test('コマンドは完了報告と取り下げ、報告は確認と返信と詳細の問い合わせができる', async () => {
  const sent: unknown[] = []
  const view = await mount(panel, { host: host(sent) })
  await open(view, /U16/)
  assert.ok(view.find({ text: 'fly secrets set RETRY_LIMIT=5' }))
  assert.ok(view.find({ text: WORDS.hostCommand }))
  await view.press({ text: WORDS.done })
  await view.press({ text: WORDS.withdraw })
  await view.press({ text: WORDS.back })
  await open(view, /R7/)
  assert.ok(JSON.stringify(view.tree()).includes('仮に「通知はありません。」と入れました'))
  assert.equal(view.find({ text: WORDS.withdraw }), null)
  await view.press({ text: WORDS.detail })
  assert.ok(view.find({ text: /知らせました/ }))
  await view.press({ text: WORDS.seen })
  await view.type({ label: WORDS.reply }, 'その文言でよい')
  await view.press({ text: WORDS.replySend })
  await view.press({ text: WORDS.hide })
  assert.ok(view.find({ text: WORDS.title }))
  assert.deepEqual(sent, [
    { store: APP, id: 'U16', action: 'done' },
    { store: APP, id: 'U16', action: 'withdraw' },
    { store: APP, id: 'R7', action: 'detail' },
    { store: APP, id: 'R7', action: 'seen' },
    { store: APP, id: 'R7', action: 'reply', reply: { note: 'その文言でよい' } },
    { store: APP, id: 'R7', hidden: true }
  ])
  await close(view)
})

test('送れなかったときは理由を出し、書いた答えを残す', async () => {
  const view = await mount(panel, { host: host([], sample, { ok: false, message: 'HQ へ送れませんでした' }) })
  await open(view, /U14/)
  // 上限の長さまで書いても、Orca が描画を断らない
  const long = 'あ'.repeat(2000)
  await view.type({ label: WORDS.note }, long)
  await view.press({ text: WORDS.choose })
  assert.ok(view.find({ text: /HQ へ送れませんでした/ }))
  assert.equal(view.valueOf({ label: WORDS.note }), long)
  await close(view)
})

test('書きかけの答えは、同じ番号の別の依頼に出さない', async () => {
  const key = `${SITE}#U14`
  const persisted = { plugin: { opened: key, drafts: { [key]: { title: '前の依頼', note: '前の答え', picks: { 説明文: '1' } } } } }
  const view = await mount(panel, { host: host([]), persisted })
  assert.equal(view.valueOf({ label: WORDS.note }), '')
  assert.equal(view.valueOf({ label: '説明文' }), '')
  await close(view)
})

test('開いていた依頼が片付いたら一覧へ戻り、何も無ければそう出す', async () => {
  const view = await mount(panel, { host: host([]), persisted: { plugin: { opened: `${SITE}#U99` } } })
  assert.ok(view.find({ text: /U13/ }))
  await view.post('items.changed', { stores: [], sent: {}, hidden: {}, answers: {} })
  assert.ok(view.find({ text: WORDS.emptyReports }))
  await close(view)
})
