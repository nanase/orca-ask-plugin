// 確かめと撮影に使う見本の一覧。Orca が動かすパネルとワーカーからは読まない。
import type { Snapshot } from './protocol'

export const SITE = '/repo/site/.claude/handoff'
export const APP = '/repo/myapp/.claude/handoff'

const plain = { host: false, waiting: false }

export const sample: Snapshot = {
  stores: [
    {
      path: SITE,
      project: 'site',
      hq: 'orca_session_id:abc',
      items: [
        { id: 'U12', kind: 'U', ask: 'approve', sid: 'S40', title: '色の変換ページの画面', ...plain, priority: 'urgent', reason: 'S40 が承認を待って停止', url: 'https://example.com/color', about: '配色と文字の大きさを直しました。暗い配色で文字が読めるかを見てください。' },
        {
          id: 'U13', kind: 'U', ask: 'choose', sid: 'S41', title: '試作とページ名などの選択', ...plain, priority: 'urgent', reason: 'S41 が答えを待って停止',
          url: 'https://example.com/compare', about: '一覧ページの作り直しに使う案を決めます。スマートフォンの幅での読みやすさを見てください。',
          questions: [
            { name: '試作', recommend: 'C', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }, { label: '全て不採用' }] },
            { name: 'ページ名', recommend: 'ア', options: [{ label: 'ア', text: '道具の一覧' }, { label: 'イ', text: '道具箱' }, { label: 'ウ', text: 'すべての道具' }] },
            { name: '説明文', recommend: '1', options: [{ label: '1', text: 'ブラウザだけで使える道具です。' }, { label: '2', text: '登録なしで、すぐに使えます。' }, { label: '3', text: '毎日の作業を短くする道具です。' }] },
            { name: 'カード', multiple: true, recommend: 'B', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }, { label: '全て不採用', exclusive: true }] }
          ]
        },
        { id: 'U14', kind: 'U', ask: 'choose', sid: 'S42', title: '共有画像の説明文の選択', ...plain, priority: 'soon', reason: '画像の書き出しが答えを待機', questions: [{ name: '説明文', recommend: '2', options: [{ label: '1', text: '便利な道具を集めました。' }, { label: '2', text: '登録なしで使える道具の一覧です。' }] }] }
      ]
    },
    {
      path: APP,
      project: 'myapp',
      hq: 'orca_session_id:def',
      items: [
        { id: 'U15', kind: 'U', ask: 'approve', sid: 'S14', title: '設定画面の余白', ...plain, priority: 'urgent', reason: 'S14 が承認を待って停止', url: 'https://example.com/settings' },
        { id: 'U16', kind: 'U', sid: 'S15', title: '本番の環境変数の追加', host: true, waiting: false, priority: 'soon', reason: '次の公開までに必要', command: 'fly secrets set RETRY_LIMIT=5' },
        { id: 'close-42', kind: 'close', sid: '-', title: '#42 のクローズ', ...plain },
        { id: 'merge-103', kind: 'merge', sid: 'S12', title: '#103 のマージ', ...plain, url: 'https://github.com/example/myapp/pull/103' },
        { id: 'R7', kind: 'R', sid: 'S11', title: '空状態の文言がデザインに無い', ...plain, priority: 'anytime', reason: '仮の文言で作業を継続中', detail: '通知が 0 件のときの文言が、デザインにありませんでした。\n\n- 仮に「通知はありません。」と入れました\n- 変えるときは、言語ファイルの 1 行を直すだけで済みます' }
      ]
    }
  ],
  sent: {},
  hidden: {},
  answers: {}
}

export const PICKS = { 試作: 'C', ページ名: 'ア', 説明文: '1', カード: ['A', 'C'] }
export const NOTE = 'A の写真の見せ方も入れてほしい'
