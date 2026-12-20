// D8-D10 (roles plan): what GET /api/monitor/my-settings returns and the cards in the main session show.
// Shared by the server and the workbench.

export type SettingBy = "owner" | "moni" | "agreed";

/** A moni ask that waits on the owner (等你决定): one thing from start to end (定法 20). */
export interface SettingAskView {
  turnId?: string;
  id: string;
  kind: "budget.raise" | "plugin.install" | "plugin.upgrade" | "channel.add" | "channel.enable" | "plugin.disable" | "cadence.change" | "tool.blocked";
  objectKey: string;
  title: string;
  /** 定法 16: the categories the server computed, and one "会怎样" line for each. */
  categories: string[];
  lines: { head: string; text: string }[];
  said: string;
  facts: [string, string][];
  words: string | null;
  // draft (定法 20 stage 3b): the plugin reads; the same thing waits for its monitor draft to be reviewed.
  stage: "ask" | "key" | "fail" | "draft" | "done";
  reason: string | null;
  status: "OPEN" | "APPROVED" | "DECLINED" | "SUPERSEDED";
  /** The button words: this change's verb (定法 16). */
  yes: string;
  no: string;
  /** Key names to fill in the browser (plugin.install / channel.add), never their values. */
  needs: string[];
  manifest: unknown;
  gapId: string | null;
  taskId: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

/** Who changed a row, when, and the owner's own words (from the same changes the revoke card lists). */
export interface ChangeMeta { by: SettingBy; at: string; words: string | null; what: string; changeKey: string | null; revoked: boolean }

export type GeneralValue = number | { start: string; end: string } | null;
export type GeneralControl =
  | { kind: "quiet"; value: Exclude<GeneralValue, number> }
  | { kind: "interval"; value: number; min: number; max: number }
  | { kind: "limit"; value: number; min: number; max: number; unit: string; zero: string };

export interface SettingRowView {
  /** Server-owned units and bounds. A read-only row has no editor. */
  control?: GeneralControl;
  key: string;
  name: string;
  value: string;
  isDefault: boolean;
  defaultText: string;
  range: string;
  last: ChangeMeta | null;
  /** 定法 17: a monitor pushed by its source has no cadence to change. */
  pushed?: boolean;
  /** An ask on this row still waits on the owner. */
  waiting: string | null;
}

export interface PluginRowView {
  watch?: import("./types").GithubWatch & { ruleId: string };
  id: string;
  kind: "source" | "channel";
  name: string;
  status: "TRIAL" | "ACTIVE" | "DISABLED" | "NONE";
  statusText: string;
  reason: string | null;
  lastReadAt: string | null;
  monitors: string[];
  needs: string[];
  hasKeys: boolean;
  last: ChangeMeta | null;
  waiting: string | null;
}

/** main: one of the design's named tools (shown first); the rest are folded under 其他工具. */
export interface ToolRowView { name: string; label: string; use: string; off: boolean; last: ChangeMeta | null; main: boolean }

export interface PreferenceRowView { id: string; topic: string; value: string; previous: string | null; at: string; changeKey: string }

export interface MySettingsView {
  settings: SettingRowView[];
  plugins: PluginRowView[];
  tools: ToolRowView[];
  resident: { name: string; label: string }[];
  preferences: PreferenceRowView[];
  asks: SettingAskView[];
  /** 定法 18: quiet hours hold now. */
  quietNow: boolean;
}

/** The page's anchor for a row: #settings/mine/<block>/<row> (定法 21). */
export const SETTINGS_PATH = "settings/mine";
export const mineHash = (block?: string, row?: string) => "#" + [SETTINGS_PATH, block, row].filter(Boolean).join("/");
