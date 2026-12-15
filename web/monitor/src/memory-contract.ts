// PA-08: explicit preferences and repeated decisions (/api/monitor/memory/*).

export interface PreferenceView {
  id: string;
  topic: string;
  value: string;
  /** "" applies to every project. */
  project: string;
  source: "settings" | "chat";
  createdAt: string;
  updatedAt: string;
}
export interface PreferenceBody { topic: string; value: string; project?: string }
export type PreferencePatch = Partial<PreferenceBody>;

/** One user, project, action, key conditions and impact. */
export interface DecisionPattern {
  project: string;
  action: string;
  conditions: Record<string, string>;
  impact: string;
}
export interface DecisionBasis { id: string; itemRef: string; choice: string; decidedAt: string }
export interface DecisionStreak {
  /** The choice of the current run; absent when there is none. */
  choice?: string;
  count: number;
  /** Three or more in a row: the next matter may be answered on the owner's behalf. */
  ready: boolean;
  reason: string;
}
export interface DecisionRecordView {
  id: string;
  itemRef: string;
  choice: string;
  source: "user" | "delegated";
  decidedAt: string;
  /** The task it belonged to has a newer revision; it no longer counts. */
  stale: boolean;
  /** Delegated rows: the three decisions it followed. */
  basis?: DecisionBasis[];
}
export interface DecisionPatternView {
  digest: string;
  pattern: DecisionPattern;
  /** 扩权、改告警标准或接收人、代码合并、生产发布: never delegated. */
  alwaysConfirm: boolean;
  streak: DecisionStreak;
  records: DecisionRecordView[];
}
export interface DecisionBody {
  pattern: { project: string; action: string; conditions?: Record<string, string>; impact: string };
  itemRef: string;
  choice: string;
  taskId?: string;
}
export interface Delegation {
  delegate: boolean;
  reason: string;
  choice?: string;
  /** Exactly three when delegate is true. */
  basis: DecisionBasis[];
  /** The delegated row written by delegationFor(). */
  recordId?: string;
}
