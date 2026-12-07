// `orca plugin check` は場面ごとにパネルを 1 回描く。ワーカーは毎回まっさらなホストで動く。
// 台帳はファイルから読むので、ここでは台帳のあるワークスペースが無い場面だけを描く。
import { defineCheck } from 'orca/testing'

export default defineCheck({
  empty: { results: { 'workspace.list': { workspaces: [], truncated: false } } }
})
