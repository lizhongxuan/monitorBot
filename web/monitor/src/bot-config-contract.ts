export interface BotOptions {
  revision: number;
  upkeep: boolean;
  frequency: "night" | "week";
  idleDays: 0 | 3 | 5 | 7 | 14;
  voice: string;
  identity: string;
}
export interface UpkeepRun {
  id: string;
  at: string;
  manual: boolean;
  checked: number;
  missing: number;
  changed: number;
  failed: boolean;
  reverted: number | null;
  skipped: number | null;
}
export interface BotConfig {
  options: BotOptions;
  personal: boolean;
  runs: UpkeepRun[];
  lastSuccess: UpkeepRun | null;
}
export type BotEdit = { requestId: string } & (
  | { action: "save"; revision: number; patch: Partial<Omit<BotOptions, "revision">> }
  | { action: "manual" }
  | { action: "undo"; runId: string }
);
export interface SkillRow {
  id: string;
  name: string;
  origin: string;
  description: string;
  version?: number;
  requirements: string[];
  state: "ready" | "blocked" | "unknown";
  reason: string;
}
