// PA-08: explicit preferences and repeated decisions (/api/monitor/memory/*).

/** Memory line L1 (design §2.1, §3): how to call the owner (one), how things are done, what the owner follows (≤5). */
export type MemoryKind = "name" | "preference" | "focus";
/** Where a preference applies: 交付 (handed-over work carries it), 说话 (how moni talks), 生活 (chat only). */
export type MemoryUse = "交付" | "说话" | "生活";

export interface PreferenceView {
  id: string;
  topic: string;
  value: string;
  /** "" applies to every project. */
  project: string;
  /** chat: the owner said it; settings: typed on the page; records: the owner clicked 〔记下〕 on a counted topic. */
  source: "settings" | "chat" | "records";
  kind: MemoryKind;
  use: MemoryUse;
  /** D6: a private item; it never reaches a sub-Bot or a proxy answer. */
  sensitive: boolean;
  /** forgotten: kept 7 days so it can be put back, read by no prompt. */
  status: "active" | "candidate" | "forgotten";
  /** The owner's own words and where they were said (§7); none for the settings page. */
  quote?: string;
  chatId?: string;
  turnId?: string;
  /** The value this one replaced (撤回 puts it back). */
  previousValue?: string;
  forgottenAt?: string;
  createdAt: string;
  updatedAt: string;
}
/**
 * use: where it applies; unsaid, the server guesses (unsure is 说话). kind "name": the page's 称呼 field (the one name,
 * replaced in place); unsaid, only a topic that is the word itself (称呼, 名字, 叫法) is the name.
 */
export interface PreferenceBody { topic: string; value: string; project?: string; use?: MemoryUse; kind?: "name" | "preference" }
export type PreferencePatch = Partial<PreferenceBody>;

/** Memory line L1 (design §4.1, §11.1): one count for 「你记得我什么」 and the settings page. */
export interface MemoryCounts { active: number; name: number; preference: number; focus: number; forgotten: number; candidate: number }
/** One row on 「设置 · 记住的事」. key: its last change, for 撤回 (POST /api/monitor/my-settings/revoke). */
export interface MemoryItemView extends PreferenceView {
  missingSource?: boolean;
  key: string;
  /** A forgotten row: the last moment 恢复 still works. */
  restoreBy?: string;
}
/** GET /api/monitor/memory/items; 以前的决定 stay on GET /api/monitor/memory/decisions. */
export interface MemoryPage {
  name: MemoryItemView | null;
  preferences: MemoryItemView[];
  focus: MemoryItemView[];
  /** Counted from task records and not clicked 〔记下〕 yet (D4 B, L5). */
  candidates: MemoryItemView[];
  /** Forgotten in the last 7 days; 恢复 puts one back. */
  forgotten: MemoryItemView[];
  counts: MemoryCounts;
}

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
