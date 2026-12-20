import { requestDigest } from "../../monitor/request-digest.ts";
export { requestDigest };
import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

import { actorFromRequest, hasRole } from "../../monitor/auth.ts";
import type { Actor, Role } from "../../monitor/domain.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { completeIdempotencyKey, reserveIdempotencyKey } from "../../monitor/store/repositories.ts";
import type { StoreScope, StoreTransaction } from "../../monitor/store/types.ts";

export interface HttpResult {
  status: number;
  body: unknown;
}

export function storeScope(actor: Actor): StoreScope {
  return { organizationId: actor.organizationId, projectId: actor.projectId, userId: actor.userId };
}

export function requestActor(request: FastifyRequest): Actor {
  return actorFromRequest(request);
}

/** A password, key or token written into a message (never sent to a model or stored in a sample). */
// Fix round 2 (D6 on the real base): 「用这个密码 abc123 登录」 has no colon, so it went to the model. A password word
// followed by a value of its own (4+ letters, digits or symbols, after 是/为 or a colon or not) counts too; 「忘了密码」
// or 「密码的提示文案」 has no value and does not.
// Credential values are rejected before persistence, including one-time codes.
// This is a data protection gate, independent of any conversation intent.
const codeLabel = String.raw`(?:验证码|动态码|动态口令|校验码|一次性密码|\botp\b|\bverification\s+code\b|\bone[- ]time\s+(?:pass(?:word|code)|code)\b)`;
const codeValue = String.raw`(?<![a-z0-9])(?=[a-z0-9 -]{0,15}\d)[a-z0-9]{3,16}(?:[ -][a-z0-9]{2,8})?(?![a-z0-9])`;
const codePattern = String.raw`(${codeLabel}\s*(?:是|为|is\b)?\s*[:：=]?\s*)${codeValue}|${codeValue}(\s*(?:是|为|is\s+(?:your\s+)?)\s*${codeLabel})`;
const inlineSecret = /(?:sk-[a-z0-9_-]{16,}|bearer\s+\S+|(?:密码|密钥|令牌|token|api[_ -]?key)\s*[:：=]|(?:密码|口令|密钥|令牌|password|passwd|api[_ -]?key)\s*(?:是|为)?\s*[A-Za-z0-9!@#$%^&*._+-]{4,})/i;
export const SECRET = new RegExp(inlineSecret.source + "|" + codePattern, "i");
const oneTimeCode = new RegExp(codePattern, "gi");
/** D6 / R1: why a message with a password or key was not taken, and the way on (a login is left to the owner). */
export const SECRET_REFUSED = "这句里有密码、验证码或密钥，我没收下，也没记下来。去掉它再说一次就行；要登录或填 Key 的那一步，我会让你自己来（Key 在「Bot 设置」的「连接设置」里填）。";
/** R6 P2-16: the same text with every such value masked. */
export function redactSecrets(text: string): string {
  return text.replace(oneTimeCode, (_, before, after) => before ? before + "***" : "***" + after)
    .replace(/sk-[a-z0-9_-]{16,}/gi, "sk-***").replace(/(bearer\s+)\S+/gi, "$1***")
    .replace(/((?:密码|密钥|令牌|token|api[_ -]?key)\s*[:：=]\s*)[^\s，。；,;]+/gi, "$1***")
    .replace(/((?:密码|口令|密钥|令牌|password|passwd|api[_ -]?key)\s*(?:是|为)?\s*)(?![:：=*])[A-Za-z0-9!@#$%^&*._+-]{4,}/gi, "$1***");
}

/** Mask quoted JSON fields as well as credentials written in ordinary text. */
const SECRET_FIELD = /("[\w-]*(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|otp|verification_code|验证码|动态码|密码|密钥|令牌)[\w-]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
export const maskToolText = (s: string) => redactSecrets(s.replace(SECRET_FIELD, '$1"***"'));

export async function idempotent(
  tx: StoreTransaction,
  input: { operationType: string; requestId: string; body: unknown },
  action: () => Promise<HttpResult>,
): Promise<HttpResult> {
  const identity = {
    operationType: input.operationType,
    requestId: input.requestId,
    requestSha256: requestDigest(input.body),
  };
  const reservation = await reserveIdempotencyKey(tx, identity);
  if (reservation.kind === "CONFLICT") return { status: 409, body: errorBody("IDEMPOTENCY_CONFLICT", "requestId 已用于不同内容") };
  if (reservation.kind === "IN_PROGRESS") return { status: 409, body: errorBody("OPERATION_IN_PROGRESS", "相同 requestId 的操作仍在处理") };
  if (reservation.kind === "REPLAY") return { status: reservation.responseStatus, body: reservation.responseBody };
  const result = await action();
  await completeIdempotencyKey(tx, identity, {
    status: result.status,
    body: result.body,
    resourceType: "operation",
  });
  return result;
}

export function errorBody(code: string, message: string, requestId?: string): { error: { code: string; message: string; requestId?: string } } {
  return { error: { code, message, ...(requestId ? { requestId } : {}) } };
}

export async function appendAudit(
  tx: StoreTransaction,
  actor: Actor,
  input: { action: string; objectType: string; objectId: string; outcome: "ALLOWED" | "DENIED" | "SUCCEEDED" | "FAILED"; details?: Record<string, unknown>; authorizationRef?: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_log
      (id, organization_id, project_id, user_id, action, object_type, object_id, outcome, authorization_ref, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [randomUUID(), actor.organizationId, actor.projectId, actor.userId,
      input.action, input.objectType, input.objectId, input.outcome,
      input.authorizationRef ?? (actor.authMode==="local" ? "local" : `fixture-or-session:${actor.roles.join(",")}`), JSON.stringify(input.details ?? {})],
  );
}

export async function denyRole(
  database: MonitorDatabase,
  actor: Actor,
  reply: FastifyReply,
  input: { action: string; objectType: string; objectId?: string },
): Promise<FastifyReply> {
  await database.transaction(storeScope(actor), (tx) => appendAudit(tx, actor, {
    action: input.action,
    objectType: input.objectType,
    objectId: input.objectId ?? "collection",
    outcome: "DENIED",
    details: { reason: "role_not_permitted" },
  }));
  return reply.code(403).send(errorBody("FORBIDDEN", "当前角色无权执行此操作"));
}

export function requireRoles(actor: Actor, ...allowed: Role[]): boolean {
  return hasRole(actor, ...allowed);
}

export function response(reply: FastifyReply, result: HttpResult): FastifyReply {
  return reply.code(result.status).send(result.body);
}

export function objectBody(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
