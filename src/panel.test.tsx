// `orca plugin test .` が、Orca と同じ実行環境と確かめを使って Node で走らせる。
import { afterEach, assert, mockHost, mount as mountPanel, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { countOf, type Progress, type Snapshot, type State, type Task } from './protocol'
import { percents, READ_MS, WORDS as PROGRESS } from './progress'
import { APP, PICKS, progress, sample, SITE } from './sample'

const { WORDS } = panel

/** 開いたパネル。途中で失敗したテストのパネルも閉じる。残すと、読み直しのタイマーで Node が終わらない */
const mounted: TestPanel[] = []
const mount: typeof mountPanel = async (...args) => {
  const view = await mountPanel(...args)
  mounted.push(view)
  return view
}
afterEach(async () => {
  for (const view of mounted.splice(0)) await view.unmount()
})

/** 送った中身を sent に、タブで開いた URL を pages に控えるホスト。answer は items.send の返事 */
function host(sent: unknown[], snapshot: Snapshot = sample, answer = { ok: true, message: '知らせました' }, pages: string[] = [], opens: () => boolean = () => true, outside: () => boolean = () => true) {
  return mockHost({
    results: { 'shell.openExternal': () => ({ opened: outside() }) },
    requests: {
      'items.list': () => snapshot,
      'progress.read': progress.plan,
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
const tab = (view: TestPanel, value: 'ask' | 'report' | 'progress') => view.select({ label: WORDS.tabs }, value)

test('一覧に優先度と理由、急ぎの件数を出し、ページを直に開ける', async () => {
  const pages: string[] = []
  const h = host([], sample, undefined, pages)
  const view = await mount(panel, { host: h })
  assert.ok(view.find({ text: /U13 試作とページ名などの選択/ }))
  assert.ok(view.find({ text: 'S41 が答えを待って停止' }))
  assert.ok(view.find({ text: '急ぎ' }))
  assert.ok(view.find({ text: '早めに' }))
  assert.ok(view.find({ text: /3 件 · 急ぎ 2 件/ }))
  assert.ok(view.find({ text: /4 件 · 急ぎ 1 件/ }))
  await view.press({ label: 'PR を開く' })
  assert.deepEqual(pages, ['https://github.com/example/myapp/pull/103'])
  assert.deepEqual(h.callsOf('shell.openExternal'), [])
  // 報告は、報告のタブにだけ出る
  assert.equal(view.find({ text: /空状態の文言/ }), null)
  await tab(view, 'report')
  assert.ok(view.find({ text: /空状態の文言/ }))
  assert.ok(view.find({ text: 'いつでも' }))
  assert.equal(view.find({ text: /U13/ }), null)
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
  const h = mockHost({ requests: { 'progress.read': [], 'items.list': () => sample, 'items.send': () => new Promise<{ ok: boolean; message: string }>((resolve) => (finish = resolve)) } })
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
  const h = mockHost({ requests: { 'progress.read': [], 'items.list': () => snapshot, 'items.send': ({ id }) => new Promise<{ ok: boolean; message: string }>((resolve) => (finish[id] = resolve)) } })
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
  const h = mockHost({ requests: { 'progress.read': [], 'items.list': () => sample, 'items.send': () => new Promise<{ ok: boolean; message: string }>((resolve) => setTimeout(() => resolve({ ok: true, message: '' }), 150)) } })
  const view = await mount(panel, { host: h })
  await tab(view, 'report')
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
  await tab(view, 'report')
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
  assert.ok(view.find({ text: WORDS.empty }))
  await tab(view, 'report')
  assert.ok(view.find({ text: WORDS.emptyReports }))
  await close(view)
})

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** 開いている所のどこかに、その文が出ているか。見出しの補足の文は、部品の一部として出る */
const shows = (view: TestPanel, text: string) => view.find({ text: new RegExp(text.replace(/[()（）|.*+?^$]/g, '\\$&')) }) !== null

/** 進捗のタブを開いた状態のパネル */
async function inProgress(value: Progress[] | (() => Progress[]), more: Record<string, unknown> = {}) {
  const h = mockHost({ requests: { 'items.list': sample, 'progress.read': value } })
  return { h, view: await mount(panel, { host: h, persisted: { plugin: { view: 'progress', ...more } } }) }
}

test('タブと見出しに、まだ答えていない件数を出す', async () => {
  const hidden = { [`${APP}#U16`]: 1 }
  const view = await mount(panel, { host: host([], { ...sample, sent: { [`${SITE}#U12`]: 1 }, hidden }) })
  const labels = () => view.findAll({ type: 'Tab' }).map((t) => t.label)
  // 依頼 7 件から、送信済みと非表示を 1 件ずつ引く
  assert.deepEqual(labels(), ['依頼 5', '報告 1', '進捗 5/12'])
  assert.ok(view.find({ type: 'Badge', text: WORDS.urgent(2) }))
  // 非表示の件数は、その種類のタブにだけ出す
  assert.ok(view.find({ text: WORDS.hidden(1) }))
  await tab(view, 'report')
  assert.equal(view.find({ text: WORDS.hidden(1) }), null)
  await close(view)
})

test('進捗のどの段でも、件数が下の段の合計と一致する', async () => {
  const { view } = await inProgress(progress.plan)
  assert.ok(shows(view, PROGRESS.ratio(12, 5)))
  assert.ok(shows(view, `${PROGRESS.ratio(9, 3)} · あなたの番 2`))
  assert.ok(shows(view, PROGRESS.ratio(3, 2)))
  assert.ok(shows(view, PROGRESS.ratio(2, 1)))
  for (const text of ['完了 5', '作業中 1', '待機中 1', 'あなたの番 2', '停止 1', '未着手 2']) assert.ok(view.find({ text }), text)
  await close(view)
})

test('グラフの幅は整数の割合で、合計が 100 になる', () => {
  assert.deepEqual(percents([1]), [100])
  assert.deepEqual(percents([1, 1, 1]), [34, 33, 33])
  // 1 件しか無いものも消さない
  assert.deepEqual(percents([1, 499]), [1, 99])
  assert.deepEqual(percents([1, 1, 1, 1, 1, 1, 494]), [1, 1, 1, 1, 1, 1, 94])
  for (const n of [[5, 1, 1, 2, 1, 2], [17, 4, 1, 3, 1, 2, 9]]) assert.equal(percents(n).reduce((a, b) => a + b, 0), 100)
})

test('まとまりから段階まで開け、依頼へ移って同じタブへ戻れる', async () => {
  const { view } = await inProgress(progress.plan)
  assert.ok(shows(view, 'あなたの番 · 画面の承認 3/4'))
  assert.ok(shows(view, '停止 · 本実装 2/4（3 時間前の記録）'))
  assert.ok(shows(view, '待機中 · 2 回目の測定'))
  assert.equal(view.find({ text: 'PR' }), null)
  await view.toggle({ label: '単位の変換' })
  assert.ok(shows(view, 'PR'))
  // 未着手と完了は、件数だけを出して閉じておく
  assert.equal(view.find({ text: '画像の縮小' }), null)
  await view.toggle({ label: '未着手 2 件' })
  assert.ok(shows(view, '画像の縮小'))
  await view.press({ text: PROGRESS.openAsk })
  assert.ok(view.find({ type: 'Heading', text: '色の変換ページの画面' }))
  await view.press({ text: WORDS.back })
  assert.ok(shows(view, '画像の縮小'))
  await close(view)
})

test('計画の無いプロジェクトは割合を出さず、古い記録を知らせる。計画の割合にも混ぜない', async () => {
  const { view } = await inProgress(progress.two)
  assert.ok(shows(view, PROGRESS.noPlan))
  assert.ok(view.find({ type: 'Callout', text: /古い情報の可能性があります/ }))
  assert.ok(shows(view, '3 件 · あなたの番 1'))
  assert.equal(view.findAll({ type: 'Tab' }).at(-1)?.label, '進捗 5/12')
  await close(view)
})

test('タスクも子も無いとき、すべて終わったとき、読めなかったとき', async () => {
  const none = await inProgress([])
  assert.ok(shows(none.view, PROGRESS.empty))
  assert.equal(none.view.findAll({ type: 'Tab' }).at(-1)?.label, '進捗')
  await close(none.view)

  const done = await inProgress(progress.done)
  assert.ok(shows(done.view, PROGRESS.ratio(12, 12)))
  // 終わったまとまりは閉じておく
  assert.equal(done.view.find({ label: '完了 9 件' }), null)
  await close(done.view)

  const broken = await inProgress(() => {
    throw new Error('broken')
  })
  assert.ok(broken.view.find({ type: 'Callout', text: PROGRESS.failed }))
  // 進捗を読めなくても、依頼には答えられる
  await tab(broken.view, 'ask')
  assert.ok(broken.view.find({ text: /U13/ }))
  assert.deepEqual(broken.view.errors, [])
  await broken.view.unmount()
})

test('1 つのプロジェクトだけ読めなくても、ほかの進捗は出す', async () => {
  const { view } = await inProgress([{ path: APP, project: 'myapp', groups: [], loose: [], at: null, stale: false, failed: true }, ...progress.plan])
  assert.ok(shows(view, PROGRESS.failed))
  assert.ok(shows(view, '単位の変換'))
  await close(view)
})

test('書きかけの答えは、タブを切り替えても消えない', async () => {
  const view = await mount(panel, { host: host([]) })
  await open(view, /U13/)
  await view.type({ label: WORDS.note }, '書きかけ')
  await view.press({ text: WORDS.back })
  await tab(view, 'progress')
  await tab(view, 'report')
  await tab(view, 'ask')
  await open(view, /U13/)
  assert.equal(view.valueOf({ label: WORDS.note }), '書きかけ')
  await close(view)
})

test('進捗は、見えている間だけ読む。書き換わった知らせが続いても、重ねて読まない', async () => {
  const running = { now: 0, most: 0, count: 0 }
  const h = mockHost({
    requests: {
      'items.list': sample,
      'progress.read': async () => {
        running.count++
        running.most = Math.max(running.most, ++running.now)
        await wait(100)
        running.now--
        return progress.plan
      }
    }
  })
  const view = await mount(panel, { host: h })
  await view.settled()
  assert.equal(running.count, 1)
  await Promise.all([1, 2, 3, 4, 5].map(() => view.post('progress.changed', null)))
  await wait(300)
  // 読んでいる間に届いた知らせは、終わった後の 1 回にまとめる
  assert.ok(running.count <= 3, String(running.count))
  assert.equal(running.most, 1)

  const before = running.count
  await view.setVisible(false)
  await view.post('progress.changed', null)
  await wait(2300)
  assert.equal(running.count, before)
  await view.setVisible(true)
  await wait(2300)
  // 隠れていた間の知らせは、見えたときに 1 回だけ読む。依頼のタブでは、知らせが無ければ読まない
  assert.equal(running.count, before + 1)
  await close(view)
})

test('進捗のタブを見ている間は、10 秒ごとに読み直す', async () => {
  let count = 0
  const { view } = await inProgress(() => {
    count++
    return progress.plan
  })
  const clock = Date.now
  try {
    await wait(2300)
    assert.equal(count, 1)
    const from = clock()
    Date.now = () => clock() + READ_MS
    await wait(2300)
    assert.equal(count, 2, `${clock() - from} ms の間に読んだ回数`)
    await wait(2300)
    assert.equal(count, 2)
  } finally {
    Date.now = clock
  }
  await close(view)
})

test('まとまりや件数がどれだけ多くても、すべて開いた画面を Orca が描ける', async () => {
  const states: State[] = ['you', 'stopped', 'working', 'idle']
  const steps = Array.from({ length: 12 }, (_, i) => `段階 ${i}`)
  // まとまりの数・1 つの中の件数・そのうち動いている件数・段階の一覧を開けるか
  const cases: [number, number, number, boolean][] = [
    [5, 100, 8, true],
    [5, 100, 20, false],
    [15, 100, 1, true],
    [2, 1000, 500, false],
    [60, 20, 10, false]
  ]
  for (const [count, size, active, stepped] of cases) {
    const groups: Task[] = Array.from({ length: count }, (_, g) => ({
      id: `T${g + 1}`, title: `まとまり ${g}`, state: 'todo',
      children: Array.from({ length: size }, (_, i): Task => ({ id: `T${1000 + g * size + i}`, title: `タスク ${g}-${i}`, ...(i < active ? { state: states[i % 4], steps, step: 3, ask: 'U12' } : { state: i % 2 ? 'todo' : 'done' }) }))
    }))
    const openIds = Object.fromEntries(groups.flatMap((g) => [[`${SITE}#${g.id}`, true], [`${SITE}#${g.id}:todo`, true], [`${SITE}#${g.id}:done`, true], ...(g.children ?? []).map((t) => [`${SITE}#${t.id}`, true])]))
    const { view } = await inProgress([{ path: SITE, project: 'site', groups, loose: [], at: 1, stale: false }], { openIds })
    const name = `${count} 個 × ${size} 件`
    assert.deepEqual(view.errors, [], name)
    assert.ok(shows(view, `まとまり ${count - 1}`), name)
    assert.equal(shows(view, '段階 11'), stepped, name)
    assert.ok(shows(view, '段階 3 4/12'), name)
    await close(view)
  }
})

test('読めなかったプロジェクトの開閉は、ほかを開閉しても忘れない', async () => {
  const openIds = { [`${APP}#loose`]: false, [`${SITE}#T999`]: true }
  const { view } = await inProgress([...progress.plan, { path: APP, project: 'myapp', groups: [], loose: [], at: null, stale: false, failed: true }], { openIds })
  await view.toggle({ label: '単位の変換' })
  const kept = view.persisted.plugin.openIds as Record<string, boolean>
  assert.equal(kept[`${APP}#loose`], false)
  // もう無いタスクの分は捨てる
  assert.equal(kept[`${SITE}#T999`], undefined)
  await close(view)
})

test('行にしなかったタスクは、状態ごとの件数で出す', async () => {
  const inside = (n: number): Task[] => Array.from({ length: n }, (_, i) => ({ id: `T${i + 10}`, title: `タスク ${i}`, state: i < 3 ? 'you' : i % 2 ? 'working' : 'idle' }))
  for (const [n, more] of [[2, { working: 4, idle: 1 }], [1000, { working: 4 }]] as const) {
    const children = inside(n)
    const group: Task = { id: 'T1', title: 'まとまり', state: 'todo', children, more }
    const { view } = await inProgress([{ path: SITE, project: 'site', groups: [group], loose: [], at: 1, stale: false }])
    const text = view.findAll({ type: 'Text' }).map((t) => t.text).find((t) => t.startsWith('ほか '))
    const total = Number(text?.match(/^ほか (\d+) 件/)?.[1])
    const each = [...(text ?? '').matchAll(/(あなたの番|作業中|待機中) (\d+)/g)].map((m) => Number(m[2]))
    assert.equal(each.reduce((a, b) => a + b, 0), total, text)
    const lines = view.findAll({ type: 'ListItem' }).length
    assert.equal(lines + total, countOf([group]), `${lines} 行と ${text}`)
    if (n === 2) assert.equal(text, 'ほか 5 件（作業中 4・待機中 1）')
    await close(view)
  }
})
