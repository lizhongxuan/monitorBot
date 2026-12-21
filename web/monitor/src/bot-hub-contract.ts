// Only projections from the local assistant service cross the settings boundary.
export type AppConnection = {
  slug: string;
  label: string;
  blurb: string;
  accountRef?: string;
  direct?: boolean;
  status: "connected" | "pending" | "available" | "unknown" | "expired";
};
export type AppDirectory = {
  apps: AppConnection[];
  configured: boolean;
  incomplete: boolean;
  manage: string;
};
export type Credential = {
  id: string;
  kind: "login" | "secret";
  name: string;
  account: string;
  used: number | null;
};
export type CredentialEdit =
  | { action: "create"; kind: "login"; name: string; username: string; value: string }
  | { action: "create"; kind: "secret"; name: string; value: string }
  | { action: "replace"; kind: Credential["kind"]; id: string; value: string }
  | { action: "remove"; kind: Credential["kind"]; id: string };
export type Timing = { type: "daily"; time: string; weekdays: number[] } | { type: "once"; at: number };
export type RoutineFields = { name: string; prompt: string; schedule: Timing };
export type Routine = {
  lastIssue?: string;
  id: string;
  name: string;
  prompt: string;
  schedule: Timing | null;
  frequency: string;
  enabled: boolean;
  held: boolean;
  limited: boolean;
  next: number | null;
  revision: number;
  runs: { time: number; state: string; result: string }[];
};
export type RoutineSummary = Pick<Routine, "id" | "name" | "frequency" | "schedule" | "enabled" | "held" | "next" | "revision" | "lastIssue">;
type Target = Pick<Routine, "id" | "revision">;
export type RoutineEdit =
  | ({ action: "create" } & RoutineFields)
  | ({ action: "edit" } & RoutineFields & Target)
  | ({ action: "pause" | "resume" | "remove" } & Target);
