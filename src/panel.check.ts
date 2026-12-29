// `orca plugin check` は場面ごとにパネルを 1 回描く。`orca plugin shot . --scenario <名前>` の撮影にも使う。
// empty だけはワーカーを通し、ほかの場面は見本の一覧をワーカーの答えの代わりに渡す。
import { defineCheck } from 'orca/testing'
import { APP, NOTE, PICKS, progress, sample, SITE } from './sample'

const requests = { 'items.list': sample, 'progress.read': progress.plan }
const inProgress = (value: (typeof progress)['plan']) => ({ requests: { 'items.list': sample, 'progress.read': value }, persisted: { plugin: { view: 'progress' } } })
const choose = `${SITE}#U13`
const draft = { title: '試作とページ名などの選択', picks: PICKS, note: NOTE }

export default defineCheck({
  empty: { results: { 'workspace.list': { workspaces: [], truncated: false } } },
  list: { requests },
  reports: { requests, persisted: { plugin: { view: 'report' } } },
  progress: inProgress(progress.plan),
  'progress-two': inProgress(progress.two),
  'progress-done': inProgress(progress.done),
  'progress-loose': inProgress(progress.loose),
  'progress-none': inProgress(progress.none),
  choose: { requests, persisted: { plugin: { opened: choose } } },
  picked: { requests, persisted: { plugin: { opened: choose, drafts: { [choose]: draft } } } },
  sent: {
    requests: { ...requests, 'items.list': { ...sample, sent: { [choose]: 1 }, answers: { [choose]: `試作 C・ページ名 ア・説明文 1・カード A と C。自由記述: ${NOTE}` } } },
    persisted: { plugin: { opened: choose } }
  },
  approve: { requests, persisted: { plugin: { opened: `${SITE}#U12` } } },
  fix: { requests, persisted: { plugin: { opened: `${SITE}#U12`, drafts: { [`${SITE}#U12`]: { title: '色の変換ページの画面', fixing: true, note: '見出しの下の余白を狭く' } } } } },
  command: { requests, persisted: { plugin: { opened: `${APP}#U16` } } },
  merge: { requests, persisted: { plugin: { opened: `${APP}#merge-103` } } },
  report: { requests, persisted: { plugin: { opened: `${APP}#R7` } } }
})
