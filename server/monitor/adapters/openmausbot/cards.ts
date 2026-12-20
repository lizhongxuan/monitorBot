// OpenMausBot updates the original options message in place. requestId, tool
// and options can still be present on a settled card.
export interface OptionCard {
  requestId?: string; requestType?: string; tool?: string; title?: string; subtitle?: string;
  options?: string[]; questionRequest?: unknown;
  commandAllowlist?: { command: string; cwd: string; providerInstanceId: string };
  held?: unknown; heldCode?: unknown;
  answered?: unknown; answeredText?: string; answeredBy?: { kind?: string };
  expired?: boolean; stopped?: boolean; dismissed?: boolean; autoApplied?: boolean; undone?: boolean;
}

export function cardState(card: OptionCard) {
  if (card.stopped) return "stopped";
  if (card.expired) return "expired";
  if (card.undone) return "undone";
  if (card.answered === "unavailable") return "dismissed";
  // A question's words (even "allow") never grant permission.
  if (card.requestType !== "permission" && card.answeredText) return "answer";
  if (card.dismissed) return "dismissed";
  if (card.requestType !== "question" && (card.answered === "allow" || card.answered === "deny")) return card.answered;
  if (card.requestType !== "permission" && card.answered === "answer") return "answer";
  if (card.answered != null || card.answeredText != null || card.autoApplied || card.answeredBy) return "dismissed";
  return "open";
}

// A loopback answer can be a rule or an owner's click. Only MonitorBot's
// own confirmation record identifies a decision made by the owner here.
export function cardSource(card: OptionCard) {
  if (card.autoApplied) return "automatic";
  switch (card.answeredBy?.kind) {
    case "loopback": return "monitorbot";
    case "session": return "person";
    case "bot": case "worker": return "automatic";
  }
}

export const cardText = (x: unknown) => typeof x === "string" && !x.includes("\0") && x.length <= 16384 ? x.trim() : "";

/** The "command" string of a shell activity's JSON input, "" when it has none, undefined when the input is not JSON. */
function commandOf(input: unknown): string | undefined {
  if (typeof input !== "string") return;
  try { const v = JSON.parse(input); return typeof v?.command === "string" ? v.command : ""; } catch { return; }
}

// Kiro's generic card has a shortened command as its subtitle. Both live
// review and history use the linked activity for the exact tool and input.
// This projection never decides whether the call may run.
export function permissionContent(card: OptionCard, activity?: { name?: string; input?: string; step?: { activity?: string } }) {
  const generic = card.tool === "tool";
  const shell = generic && activity?.step?.activity === "command" ? commandOf(activity.input) : undefined;
  const tool = shell !== undefined ? "run_command" : cardText(activity?.name) || cardText(generic ? card.subtitle : card.tool);
  const input = cardText(activity?.input) || (!generic ? cardText(card.subtitle) : "");
  return { tool, input, shell };
}
