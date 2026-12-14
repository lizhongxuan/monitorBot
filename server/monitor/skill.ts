import { createHash } from "node:crypto";

export const MAX_SKILL_CONTENT_CHARS = 4_000;
export const MAX_BOT_SKILL_GUIDANCE_CHARS = 6_000;

export interface SkillSnapshot {
  skillRef: string;
  capabilityId: string;
  capabilityVersion: number;
  contentSha256: string;
  content: string;
}

export function skillContentError(content: string): string | null {
  if (!content.trim()) return "Skill 正文不能为空";
  if (content.length > MAX_SKILL_CONTENT_CHARS) return `Skill 正文最多 ${MAX_SKILL_CONTENT_CHARS} 个字符`;
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(content)) return "Skill 正文包含不支持的控制字符";
  return null;
}

export function makeSkillSnapshot(input: Omit<SkillSnapshot, "contentSha256">): SkillSnapshot {
  return {
    ...input,
    contentSha256: createHash("sha256").update(input.content).digest("hex"),
  };
}

export function parseSkillSnapshot(value: unknown): SkillSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const snapshot = value as Record<string, unknown>;
  if (Object.keys(snapshot).sort().join(",") !== "capabilityId,capabilityVersion,content,contentSha256,skillRef"
    || typeof snapshot.skillRef !== "string" || !snapshot.skillRef.trim() || snapshot.skillRef.length > 500
    || typeof snapshot.capabilityId !== "string" || !snapshot.capabilityId.trim() || snapshot.capabilityId.length > 80
    || !Number.isInteger(snapshot.capabilityVersion) || Number(snapshot.capabilityVersion) < 1
    || typeof snapshot.content !== "string" || snapshot.content.length > MAX_SKILL_CONTENT_CHARS
    || typeof snapshot.contentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(snapshot.contentSha256)) return null;
  const expectedHash = createHash("sha256").update(snapshot.content).digest("hex");
  if (snapshot.contentSha256 !== expectedHash
    || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(snapshot.content)) return null;
  return {
    skillRef: snapshot.skillRef,
    capabilityId: snapshot.capabilityId,
    capabilityVersion: Number(snapshot.capabilityVersion),
    contentSha256: snapshot.contentSha256,
    content: snapshot.content,
  };
}
