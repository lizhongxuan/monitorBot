export interface CollectionRosterMember {
  id: string;
  name: string;
  aliases?: string[];
}

export interface CollectionRoster {
  complete: boolean;
  members: CollectionRosterMember[];
}

export type CollectionZone = "formal" | "draft";

export interface CollectionFile {
  path: string;
  name: string;
  memberId?: string;
  zone: CollectionZone;
  version?: string;
  replaces?: string;
  sha256: string;
  submittedAt?: string;
  observedAt: string;
}

export type MemberCollectionStatus = "formal" | "draft" | "conflict" | "missing";

export interface MemberReconciliation {
  memberId: string;
  name: string;
  status: MemberCollectionStatus;
  activeFile?: CollectionFile;
  supersededFiles: CollectionFile[];
  duplicateFiles: CollectionFile[];
  draftFiles: CollectionFile[];
  conflictFiles: CollectionFile[];
}

export interface ReconcileCollectionInput {
  roster: CollectionRoster;
  files: readonly CollectionFile[];
  coverageComplete: boolean;
  deadlineAt?: Date | string | null;
  graceMinutes?: number;
  now: Date | string;
}

export interface ReconcileCollectionResult {
  rosterIncomplete: boolean;
  coverageStatus: "complete" | "incomplete";
  canDeclareMissing: boolean;
  pastDeadline: boolean;
  allFormalReady: boolean;
  formalCount: number;
  expectedCount: number | null;
  members: MemberReconciliation[];
  missingMembers: string[];
  draftOnlyMembers: string[];
  conflictMembers: Array<{ memberId: string; name: string; files: CollectionFile[] }>;
  unmatchedFiles: CollectionFile[];
  activeFormalFiles: CollectionFile[];
}

function fileStem(name: string): string {
  const base = name.replace(/^.*[/\\]/, "");
  return base.replace(/\.[^.]+$/, "");
}

function memberTokens(member: CollectionRosterMember): string[] {
  const tokens = [member.id, member.name, ...(member.aliases ?? [])]
    .map((t) => t.trim())
    .filter(Boolean);
  return [...new Set(tokens)];
}

function matchMember(file: CollectionFile, members: readonly CollectionRosterMember[]): CollectionRosterMember | null {
  if (file.memberId) {
    const target = file.memberId.trim();
    const exactId = members.find((m) => m.id === target);
    if (exactId) return exactId;
    const matches = members.filter((m) => memberTokens(m).includes(target));
    return matches.length === 1 ? matches[0]! : null;
  }

  const stem = fileStem(file.name).trim();
  if (!stem) return null;

  // 1. Exact stem match against id, name, or alias.
  const exactMatches = members.filter((m) => memberTokens(m).includes(stem));
  if (exactMatches.length === 1) return exactMatches[0]!;
  if (exactMatches.length > 1) return null;

  // 2. Prefix match where stem starts with token followed by a boundary separator.
  let best: { member: CollectionRosterMember; length: number } | null = null;
  let tied = false;
  const separator = /^[\s_\-.(（vV0-9]/;
  for (const member of members) {
    for (const token of memberTokens(member)) {
      if (stem.startsWith(token) && stem.length > token.length && separator.test(stem.slice(token.length))) {
        if (!best || token.length > best.length) {
          best = { member, length: token.length };
          tied = false;
        } else if (token.length === best.length && best.member.id !== member.id) {
          tied = true;
        }
      }
    }
  }
  return best && !tied ? best.member : null;
}

function referencesFile(replaces: string, candidate: CollectionFile): boolean {
  const ref = replaces.trim();
  if (!ref) return false;
  return (
    (candidate.version !== undefined && candidate.version === ref) ||
    candidate.name === ref ||
    candidate.path === ref ||
    fileStem(candidate.name) === ref
  );
}

function reconcileMember(member: CollectionRosterMember, memberFiles: readonly CollectionFile[]): MemberReconciliation {
  const formalFiles = memberFiles.filter((f) => f.zone === "formal");
  const draftFiles = memberFiles.filter((f) => f.zone === "draft");

  if (formalFiles.length === 0) {
    return {
      memberId: member.id,
      name: member.name,
      status: draftFiles.length > 0 ? "draft" : "missing",
      supersededFiles: [],
      duplicateFiles: [],
      draftFiles,
      conflictFiles: [],
    };
  }

  // A separate unreferenced file must not mask a cycle. Resolve only
  // unambiguous edges, including when a version label is also a filename.
  const conflict = (): MemberReconciliation => ({
    memberId: member.id, name: member.name, status: "conflict", supersededFiles: [],
    duplicateFiles: [], draftFiles, conflictFiles: [...formalFiles],
  });
  const edges = new Map<CollectionFile, CollectionFile[]>();
  const superseded = new Set<CollectionFile>();
  for (const newer of formalFiles) {
    const ref = newer.replaces;
    if (!ref) continue;
    const older = formalFiles.filter(f=>f!==newer && referencesFile(ref,f));
    if (new Set(older.map(f=>f.sha256)).size > 1 ||
        (!older.length && referencesFile(ref,newer))) return conflict();
    edges.set(newer,older);
    for (const f of older) superseded.add(f);
  }
  const visiting = new Set<CollectionFile>(), visited = new Set<CollectionFile>();
  function cyclic(f:CollectionFile):boolean {
    if (visiting.has(f)) return true;
    if (visited.has(f)) return false;
    visiting.add(f);
    if (edges.get(f)?.some(cyclic)) return true;
    visiting.delete(f);
    visited.add(f);
    return false;
  }
  if (formalFiles.some(cyclic)) return conflict();
  const remaining = formalFiles.filter((f) => !superseded.has(f));
  const supersededFiles = formalFiles.filter((f) => superseded.has(f));

  // Collapse exact-content sha256 duplicates deterministically (never by mtime).
  const distinctHashes = new Set(remaining.map((f) => f.sha256));
  if (distinctHashes.size > 1) {
    return {
      memberId: member.id,
      name: member.name,
      status: "conflict",
      supersededFiles,
      duplicateFiles: [],
      draftFiles,
      conflictFiles: remaining,
    };
  }

  const sortedRemaining = [...remaining].sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
  const [activeFile, ...duplicateFiles] = sortedRemaining;
  return {
    memberId: member.id,
    name: member.name,
    status: "formal",
    activeFile: activeFile!,
    supersededFiles,
    duplicateFiles,
    draftFiles,
    conflictFiles: [],
  };
}

function toTimestampMs(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const ms = typeof value === "string" ? Date.parse(value) : value.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function reconcileCollection(input: ReconcileCollectionInput): ReconcileCollectionResult {
  const { roster, files, coverageComplete, deadlineAt, graceMinutes = 0, now } = input;
  const rosterIncomplete = !roster.complete;
  const effectiveMembers: CollectionRosterMember[] = [...roster.members];
  const byMember = new Map<string, CollectionFile[]>(effectiveMembers.map((m) => [m.id, []]));
  const unmatchedFiles: CollectionFile[] = [];

  for (const file of files) {
    const matched = matchMember(file, effectiveMembers);
    if (matched) {
      byMember.get(matched.id)!.push(file);
    } else if (rosterIncomplete && file.memberId?.trim()) {
      const id = file.memberId.trim();
      const adhoc: CollectionRosterMember = { id, name: id };
      effectiveMembers.push(adhoc);
      byMember.set(id, [file]);
    } else {
      unmatchedFiles.push(file);
    }
  }

  const members = effectiveMembers.map((m) => reconcileMember(m, byMember.get(m.id) ?? []));
  const formalCount = members.filter((m) => m.status === "formal").length;
  const conflictMembers = members
    .filter((m) => m.status === "conflict")
    .map((m) => ({ memberId: m.memberId, name: m.name, files: m.conflictFiles }));
  const draftOnlyMembers = members.filter((m) => m.status === "draft").map((m) => m.name);

  const coverageStatus = coverageComplete ? "complete" : "incomplete";
  const complete = roster.complete && coverageComplete;
  const missingMembers = complete
    ? members.filter((m) => m.status === "missing" || m.status === "draft").map((m) => m.name)
    : [];

  const nowMs = toTimestampMs(now);
  const deadlineMs = toTimestampMs(deadlineAt);
  const pastDeadline =
    nowMs !== null && deadlineMs !== null && nowMs >= deadlineMs + Math.max(0, graceMinutes) * 60_000;

  const allFormalReady =
    roster.complete &&
    coverageComplete &&
    roster.members.length > 0 &&
    formalCount === roster.members.length &&
    conflictMembers.length === 0;

  const activeFormalFiles = members
    .filter((m) => m.status === "formal" && m.activeFile)
    .map((m) => m.activeFile!);

  return {
    rosterIncomplete,
    coverageStatus,
    canDeclareMissing: complete && (deadlineAt == null || pastDeadline),
    pastDeadline,
    allFormalReady,
    formalCount,
    expectedCount: roster.complete ? roster.members.length : null,
    members,
    missingMembers,
    draftOnlyMembers,
    conflictMembers,
    unmatchedFiles,
    activeFormalFiles,
  };
}
