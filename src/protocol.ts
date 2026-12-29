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
  /** どのタスクの依頼か（T12）。書かれていなければ、依頼元の S番号で結び付ける */
  task?: string
}

/** 人への依頼か。R（報告）でなければ依頼 */
export function isAsk(item: Item): boolean {
  return item.kind !== 'R'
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

/** タスクの状態。you は人の番、stopped は子が止まっている、unknown は Orca に尋ねても分からない */
export type State = 'done' | 'working' | 'idle' | 'stopped' | 'you' | 'todo' | 'unknown'

/** タスク 1 件。children があるものはまとまりで、数えるのは末端のタスクだけ */
export type Task = {
  /** T12。計画に無い子は S 番号 */
  id: string
  title: string
  state: State
  /** 状態の補足（「子の画面で承認待ち」など） */
  note?: string
  /** 対応する依頼の ID */
  ask?: string
  /** 段階の名前。動いているタスクにだけ付ける */
  steps?: string[]
  /** 今の段階（steps の何番目か） */
  step?: number
  /** steps に無い段階。HQ が自由に書いたもの */
  doing?: string
  /** 段階の記録が古いとき、何時間前のものか */
  age?: number
  children?: Task[]
  /** 大きさの都合で名前を省いた、すぐ下のタスクの件数 */
  more?: Partial<Record<State, number>>
}

/** 保管先 1 つぶんの進捗 */
export type Progress = {
  /** 保管先の絶対パス */
  path: string
  project: string
  /** 計画にあるタスク。空なら、HQ がまだ登録していない */
  groups: Task[]
  /** どのタスクにも結び付いていない子 */
  loose: Task[]
  /** HQ が台帳に最後に書いた時刻 */
  at: number | null
  /** 終わっていないタスクがあるのに、HQ の記録が古い */
  stale: boolean
  /** 読めなかった */
  failed?: boolean
}

/** 末端のタスクの数。state を渡すと、その状態のものだけを数える */
export function countOf(tasks: Task[], state?: State): number {
  let n = 0
  for (const t of tasks) {
    if (t.children) n += countOf(t.children, state)
    else if (!state || t.state === state) n++
    if (t.more) n += state ? (t.more[state] ?? 0) : Object.values(t.more).reduce((a, b) => a + b, 0)
  }
  return n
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
    /** 進捗を読み直して返す。Orca に子の状態を尋ねるので、パネルが見えている間だけ呼ぶ */
    'progress.read': { output: Progress[] }
    /** ページを Orca のタブで開く。開くのは http と https だけ */
    'page.open': { input: { url: string }; output: { ok: boolean } }
  }
  interface PluginPanelEvents {
    /** 一覧が変わった */
    'items.changed': Snapshot
    /** タスクの一覧かハンドオフが書き換わった。中身は progress.read で読む */
    'progress.changed': null
  }
}
