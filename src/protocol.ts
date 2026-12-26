// パネルとワーカーの取り決め。src/panel.tsx と src/worker.ts の両方が読む。
/** 優先度。急ぎ・早めに・いつでも */
export type Priority = 'urgent' | 'soon' | 'anytime'

/** 選ぶ項目 1 つ。text のある選択肢は、文そのものを読んで選ぶもの */
export type Question = {
  name: string
  /** いくつでも選べる。無ければ 1 つだけ選ぶ */
  multiple?: boolean
  /** おすすめの選択肢の label */
  recommend?: string
  options: Option[]
}

/** exclusive は、multiple の項目で、ほかの選択肢と一緒に選べないもの（「全て不採用」など） */
export type Option = { label: string; text?: string; exclusive?: boolean }

/** 台帳の未解決の項目 1 件。hq スキルの ledger.sh が書くファイルの frontmatter から読む */
export type Item = {
  /** U3・merge-103・close-42・R7 など */
  id: string
  /** U・merge・close は人への依頼、R は報告 */
  kind: string
  /** 見て答えてもらう U。approve は OK か修正の依頼、choose は案の選択 */
  ask?: 'approve' | 'choose'
  /** 依頼元の S 番号。無いときは - */
  sid: string
  title: string
  /** 人が打つコマンド。ask の無い U のときだけある */
  command?: string
  /** コマンドが長すぎて command に入れられなかった */
  longCommand?: boolean
  /** 別の環境で打つ U（place: host） */
  host: boolean
  /** 子が人の判断を待って止まっている報告（state: wait） */
  waiting: boolean
  priority?: Priority
  /** その優先度にした理由 */
  reason?: string
  /** 見てほしいページ。http か https だけ */
  url?: string
  /** 何のための依頼で、何を見ればよいか */
  about?: string
  /** ask が choose のときの選ぶ項目 */
  questions?: Question[]
  /** 報告の詳細。長いときは途中まで */
  detail?: string
}

/** 急ぎとして扱うか。子が止まっている報告は、付いている優先度にかかわらず急ぎとする */
export function isUrgent(item: Item): boolean {
  return item.waiting || item.priority === 'urgent'
}

/** HQ の保管先（.claude/handoff）1 つぶん */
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
export type Snapshot = {
  stores: Store[]
  sent: Record<string, number>
  hidden: Record<string, number>
  /** HQ へ送った答え（`保管先#ID` → 「試作 C・ページ名 ア」など） */
  answers: Record<string, string>
}

/**
 * HQ へ知らせる中身。done は完了報告、withdraw は取り下げ、detail は報告の詳細を尋ねる。
 * ok と fix は画面の承認、choose は案の選択、seen は報告の確認、reply は報告への返信
 */
export type Action = 'done' | 'withdraw' | 'detail' | 'ok' | 'fix' | 'choose' | 'seen' | 'reply'

/** 項目の name → 選んだ選択肢の label。multiple の項目は配列 */
export type Picks = Record<string, string | string[]>

/** 人が選んだものと書いたもの */
export type Reply = { picks?: Picks; note?: string }

/** 項目 1 つで選んだ label */
export function pickedIn(picks: Picks | undefined, name: string): string[] {
  const value = picks?.[name]
  return value ? [value].flat() : []
}

declare module 'orca' {
  interface PluginRequests {
    /** すべての保管先と、その項目を読み直して返す */
    'items.list': { output: Snapshot }
    /** 項目 1 件について HQ へ知らせる */
    'items.send': {
      input: { store: string; id: string; action: Action; reply?: Reply }
      output: { ok: boolean; message: string }
    }
    /** 項目をこのパネルでだけ隠す。hidden が false なら隠すのをやめる。台帳は変えない */
    'items.hide': { input: { store: string; id: string; hidden: boolean }; output: Snapshot }
    /** ページを Orca のタブで開く。開くのは http と https だけ */
    'page.open': { input: { url: string }; output: { ok: boolean } }
  }
  interface PluginPanelEvents {
    /** 一覧が変わった */
    'items.changed': Snapshot
  }
}
