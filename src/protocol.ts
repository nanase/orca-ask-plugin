// パネルとワーカーの取り決め。src/panel.tsx と src/worker.ts の両方が読む。
export {}

/** 台帳の未解決の項目 1 件。hq スキルの ledger.sh が書くファイルの frontmatter から読む。 */
export type Item = {
  /** U3・merge-103・close-42・R7 など */
  id: string
  /** U・merge・close は人への依頼、R は報告 */
  kind: string
  /** 依頼元の S 番号。無いときは - */
  sid: string
  title: string
  /** 人が打つコマンド。U のときだけある */
  command?: string
  /** 別の環境で打つ U（place: host） */
  host: boolean
  /** 子が人の判断を待って止まっている報告（state: wait） */
  waiting: boolean
}

/** HQ の保管先（.claude/handoff）1 つぶん。 */
export type Store = {
  /** 保管先の絶対パス */
  path: string
  /** 保管先を持つプロジェクトの名前 */
  project: string
  /** HQ の宛先。orca.sh status が .hq_to に残す。まだ無ければ null */
  hq: string | null
  items: Item[]
}

/** 一覧と、HQ へ知らせた項目・パネルで隠した項目（どちらも `保管先#ID` → 時刻） */
export type Snapshot = { stores: Store[]; sent: Record<string, number>; hidden: Record<string, number> }

/** HQ へ知らせる中身。done は完了報告、withdraw は取り下げ、detail は報告の詳細を尋ねる */
export type Action = 'done' | 'withdraw' | 'detail'

declare module 'orca' {
  interface PluginRequests {
    /** すべての保管先と、その項目を読み直して返す */
    'items.list': { output: Snapshot }
    /** 項目 1 件について HQ へ知らせる */
    'items.send': {
      input: { store: string; id: string; action: Action }
      output: { ok: boolean; message: string }
    }
    /** 項目をこのパネルでだけ隠す。hidden が false なら隠すのをやめる。台帳は変えない */
    'items.hide': { input: { store: string; id: string; hidden: boolean }; output: Snapshot }
  }
  interface PluginPanelEvents {
    /** 一覧が変わった */
    'items.changed': Snapshot
  }
}
