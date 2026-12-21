import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

import type { Actor } from "../../monitor/domain.ts";
import { capabilityBlockerText } from "../../monitor/request-analysis.ts";
import { hasRole } from "../../monitor/auth.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { validateInputContract } from "../../monitor/connector-parameters.ts";
import { skillContentError } from "../../monitor/skill.ts";
import { isLocalSourceRef, localSourceRefError } from "../../monitor/adapters/source/local.ts";
import { parseSourceProfile, sourceDelivery } from "../../monitor/source-profile.ts";
import { createOperation, enqueueJob, listCapabilities, listGaps, upsertCapability, upsertGap } from "../../monitor/store/repositories.ts";
import { appendAudit, denyRole, errorBody, idempotent, requestActor, requireRoles, response, storeScope } from "./shared.ts";

interface CapabilityBody {
  requestId: string;
  name: string;
  domain?: string;
  objectType?: string;
  tags?: string[];
  scope?: string | Record<string, unknown>;
  freshnessSeconds?: number;
  status?: "AVAILABLE" | "LIMITED" | "UNAVAILABLE";
  sourceType: "DATA_SOURCE" | "API" | "TOOL" | "SKILL" | "OTHER";
  sourceRef?: string;
  skillContent?: string;
  inputContract?: Record<string, unknown>;
  outputContract?: Record<string, unknown>;
  credentialRef?: string;
  sourceProfile?: Record<string, unknown> | null;
}

function publicCapability(row: Record<string, unknown>, canViewSkillRefs: boolean): Record<string, unknown> {
  const { credentialRef: _credentialRef, sourceRef, skillContent, ...safe } = row;
  const status = row.status === "ACTIVE" ? "AVAILABLE" : row.status;
  const storedScope = row.scope;
  const scope = typeof storedScope === "string"
    ? storedScope
    : storedScope && typeof storedScope === "object" && "description" in storedScope
      ? String((storedScope as Record<string, unknown>).description ?? "")
      : "";
  return {
    ...safe,
    ...(canViewSkillRefs && row.sourceType === "SKILL" && typeof sourceRef === "string" ? { skillRef: sourceRef } : {}),
    ...(canViewSkillRefs && row.sourceType === "SKILL" && typeof skillContent === "string" ? { skillContent } : {}),
    scope,
    status,
    sourceProfile: row.sourceProfile ?? null,
    delivery: sourceDelivery(row),
  };
}

function gapSummary(row: Record<string, unknown>, request?: Record<string, unknown>) {
  if (row.status !== "OPEN" || !Array.isArray(row.evidence)) return;
  const check = row.evidence[0];
  if (check?.kind === "capability_lookup" && check.blocker)
    return capabilityBlockerText(check.blocker, request ?? check).receipt;
  // One shared source can pass for one request and still block another.
  if (check?.kind !== "capability_recheck" || !request || !Array.isArray(check.requests)) return;
  const own = check.requests.find((r: { id: string }) => r.id === request.id);
  if (own?.available) return "这项需求的数据源已通过复检，关联的其他需求仍需处理。";
  if (own?.blocker) return capabilityBlockerText(own.blocker,request).receipt;
}

export function publicGap(row: Record<string, unknown>, request?: Record<string, unknown>): Record<string, unknown> {
  const summary = gapSummary(row, request);
  const last = Array.isArray(row.evidence) && row.evidence.find(e => e?.kind === "capability_recheck");
  return {
    id: row.id,
    title: row.title,
    ...(summary && {summary}),
    reason: row.status === "OPEN" && Array.isArray(row.evidence) && row.evidence[0]?.kind === "recheck_interrupted"
      ? "复检中断，请重试。" + row.reason : row.reason,
    impact: row.impact,
    recommendation: row.recommendation,
    status: row.status,
    requestIds: row.requestIds,
    ...(last && typeof last.checkedAt === "string" &&
        ((row.status === "OPEN" && last.available === false) || (row.status === "RESOLVED" && last.available === true))
      ? { recheck: { at: last.checkedAt, passed: last.available === true } } : {}),
    version: row.version,
    updatedAt: row.updatedAt,
  };
}

function actorScope(actor: Actor) {
  return storeScope(actor);
}

const capabilityProperties = {
  requestId: { type: "string", minLength: 8, maxLength: 200 },
  name: { type: "string", minLength: 1, maxLength: 240 },
  domain: { type: "string", maxLength: 200 },
  objectType: { type: "string", maxLength: 120 },
  tags: { type: "array", maxItems: 30, items: { type: "string", maxLength: 80 } },
  scope: { oneOf: [{ type: "string", maxLength: 240 }, { type: "object", additionalProperties: true }] },
  freshnessSeconds: { type: "integer", minimum: 1, maximum: 31_536_000 },
  status: { type: "string", enum: ["AVAILABLE", "LIMITED", "UNAVAILABLE"] },
        sourceType: { type: "string", enum: ["DATA_SOURCE", "API", "TOOL", "SKILL", "OTHER", "api", "tool", "skill", "sample"] },
  sourceRef: { type: "string", maxLength: 500 },
  skillContent: { type: "string", minLength: 1, maxLength: 4000 },
  inputContract: { type: "object", additionalProperties: true },
  outputContract: { type: "object", additionalProperties: true },
  credentialRef: { type: "string", maxLength: 500 },
  sourceProfile: { oneOf: [{ type: "null" }, { type: "object", additionalProperties: true }] },
};

export async function registerCatalogRoutes(app: FastifyInstance, deps: { database: MonitorDatabase }): Promise<void> {
  app.get<{ Querystring: { domain?: string; objectType?: string; tag?: string; status?: "AVAILABLE" | "LIMITED" | "UNAVAILABLE" } }>("/api/monitor/capabilities", {
    schema: {
      querystring: {
        type: "object", additionalProperties: false,
        properties: {
          domain: { type: "string", maxLength: 200 },
          objectType: { type: "string", maxLength: 120 },
          tag: { type: "string", maxLength: 80 },
          status: { type: "string", enum: ["AVAILABLE", "LIMITED", "UNAVAILABLE"] },
        },
      },
    },
  }, async (request) => {
    const actor = requestActor(request);
    const canViewSkillRefs = hasRole(actor, "admin", "operator", "reviewer");
    const storedStatus = request.query.status === "AVAILABLE" ? "ACTIVE" : request.query.status;
    const items = await deps.database.transaction(actorScope(actor), (tx) => listCapabilities(tx, {
      limit: 200,
      ...(storedStatus ? { status: storedStatus } : {}),
      ...(request.query.domain ? { domain: request.query.domain } : {}),
      ...(request.query.objectType ? { objectType: request.query.objectType } : {}),
      ...(request.query.tag ? { tag: request.query.tag } : {}),
    }));
    return { items: items.map((item) => publicCapability(item, canViewSkillRefs)) };
  });

  app.post<{ Body: CapabilityBody }>("/api/monitor/capabilities", {
    schema: {
      body: {
        type: "object", additionalProperties: false, required: ["requestId", "name", "sourceType"],
        properties: capabilityProperties,
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin")) return denyRole(deps.database, actor, reply, { action: "capability.create", objectType: "capability" });
    const body = request.body;
    if (!body.name.trim()) {
      return reply.code(400).send(errorBody("CAPABILITY_NAME_REQUIRED", "请填写能力名称。"));
    }
    if (body.inputContract !== undefined) {
      const contract = validateInputContract(body.inputContract);
      if (!contract.ok) {
        return reply.code(422).send(errorBody("CONNECTOR_CONTRACT_INVALID", "数据连接器 inputContract 不符合支持的安全结构"));
      }
    }
    let sourceProfile: Record<string, unknown> | null | undefined;
    if (body.sourceProfile !== undefined && body.sourceProfile !== null) {
      const parsed = parseSourceProfile(body.sourceProfile);
      if (!parsed.ok) return reply.code(422).send(errorBody("SOURCE_PROFILE_INVALID", parsed.error));
      sourceProfile = { ...parsed.profile };
    } else if (body.sourceProfile === null) sourceProfile = null;
    const sourceType = ({ api: "API", tool: "TOOL", skill: "SKILL", sample: "DATA_SOURCE" } as Record<string, string>)[body.sourceType] ?? body.sourceType;
    // R8: a local file or repository is read only inside the fixed workspace folder (PA-02 default scope).
    const localError = body.sourceRef && isLocalSourceRef(body.sourceRef) ? localSourceRefError(body.sourceRef) : null;
    if (localError) return reply.code(422).send(errorBody("SOURCE_REF_OUTSIDE_WORKSPACE", localError));
    if (body.skillContent !== undefined) {
      const problem = sourceType !== "SKILL" ? "只有 SKILL 能力可以登记 Skill 正文" : skillContentError(body.skillContent);
      if (problem) return reply.code(422).send(errorBody("SKILL_CONTENT_INVALID", problem));
    }
    const result = await deps.database.transaction(actorScope(actor), async (tx) => idempotent(tx, {
      operationType: "monitor.capability.create",
      requestId: body.requestId,
      body,
    }, async () => {
      const existingSkill = sourceType === "SKILL" && body.sourceRef
        ? await tx.query<{
          id: string;
          businessDomain: string;
          objectType: string;
          tags: string[];
          scope: Record<string, unknown>;
          freshnessSeconds: number | null;
          inputContract: Record<string, unknown>;
          outputContract: Record<string, unknown>;
          credentialRef: string | null;
        }>(
          `SELECT id, business_domain AS "businessDomain", object_type AS "objectType", tags,
                  scope, refresh_seconds AS "freshnessSeconds", input_contract AS "inputContract",
                  output_contract AS "outputContract", credential_ref AS "credentialRef"
             FROM capabilities
            WHERE organization_id = $1 AND project_id = $2
              AND source_type = 'SKILL' AND source_ref = $3 AND status = 'ACTIVE'
            ORDER BY updated_at DESC, id LIMIT 2 FOR UPDATE`,
          [actor.organizationId, actor.projectId, body.sourceRef],
        )
        : null;
      if (existingSkill && (existingSkill.rowCount ?? 0) > 1) {
        return { status: 409, body: errorBody("SKILL_REFERENCE_AMBIGUOUS", "同一 Skill 引用存在多个启用版本，请先整理能力目录") };
      }
      const existingSkillRow = existingSkill?.rows[0];
      const row = await upsertCapability(tx, {
        id: existingSkillRow?.id ?? randomUUID(),
        name: body.name.trim(),
        ...(body.domain !== undefined ? { businessDomain: body.domain.trim() } : existingSkillRow ? { businessDomain: existingSkillRow.businessDomain } : {}),
        ...(body.objectType !== undefined ? { objectType: body.objectType.trim() } : existingSkillRow ? { objectType: existingSkillRow.objectType } : {}),
        ...(body.tags !== undefined ? { tags: body.tags } : existingSkillRow ? { tags: existingSkillRow.tags } : {}),
        ...(body.scope !== undefined
          ? { scope: typeof body.scope === "string" ? { description: body.scope.trim() } : body.scope }
          : existingSkillRow ? { scope: existingSkillRow.scope } : {}),
        ...(body.freshnessSeconds !== undefined ? { freshnessSeconds: body.freshnessSeconds }
          : existingSkillRow?.freshnessSeconds != null ? { freshnessSeconds: existingSkillRow.freshnessSeconds } : {}),
        sourceType,
        ...(body.sourceRef !== undefined ? { sourceRef: body.sourceRef } : {}),
        ...(body.skillContent !== undefined ? { skillContent: body.skillContent.trim() } : {}),
        ...(body.inputContract !== undefined ? { inputContract: body.inputContract } : existingSkillRow ? { inputContract: existingSkillRow.inputContract } : {}),
        ...(body.outputContract !== undefined ? { outputContract: body.outputContract } : existingSkillRow ? { outputContract: existingSkillRow.outputContract } : {}),
        ...(body.credentialRef !== undefined
          ? { credentialRef: body.credentialRef }
          : typeof existingSkillRow?.credentialRef === "string" ? { credentialRef: existingSkillRow.credentialRef } : {}),
        status: body.status === "UNAVAILABLE" ? "UNAVAILABLE" : "ACTIVE",
        ...(sourceProfile !== undefined ? { sourceProfile } : {}),
      });
      const item = publicCapability(row, true);
      const updatedSkill = Boolean(existingSkill?.rows[0]);
      await appendAudit(tx, actor, {
        action: updatedSkill ? "capability.skill.version.create" : "capability.create",
        objectType: "capability", objectId: String(row.id), outcome: "SUCCEEDED",
        details: { requestId: body.requestId, ...(sourceType === "SKILL" ? { skillVersion: row.version } : {}) },
      });
      return { status: updatedSkill ? 200 : 201, body: item };
    }));
    return response(reply, result);
  });

  app.get("/api/monitor/gaps", async (request) => {
    const actor = requestActor(request);
    const items = await deps.database.transaction(actorScope(actor), (tx) => listGaps(tx, { limit: 200 }));
    return { items: items.map(gap=>publicGap(gap)) };
  });

  app.post<{ Params: { id: string }; Body: { requestId: string; expectedVersion?: number } }>("/api/monitor/gaps/:id/rechecks", {
    schema: {
      params: { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } },
      body: {
        type: "object", additionalProperties: false, required: ["requestId"],
        properties: { requestId: { type: "string", minLength: 8, maxLength: 200 }, expectedVersion: { type: "integer", minimum: 1 } },
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "gap.recheck", objectType: "gap", objectId: request.params.id });
    const body = request.body;
    const result = await deps.database.transaction(actorScope(actor), async (tx) => idempotent(tx, {
      operationType: "monitor.gap.recheck", requestId: body.requestId,
      body: { ...body, gapId: request.params.id },
    }, async () => {
      // Serialize different request ids for the same gap before testing its version.
      await tx.query("SELECT id FROM gaps WHERE organization_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE",
        [tx.scope.organizationId, tx.scope.projectId, request.params.id]);
      const gap = (await listGaps(tx, { id: request.params.id }))[0];
      if (!gap) return { status: 404, body: errorBody("NOT_FOUND", "缺口不存在或不可见") };
      if (body.expectedVersion !== undefined && Number(gap.version) !== body.expectedVersion) {
        return { status: 409, body: errorBody("VERSION_CONFLICT", "缺口已更新，请刷新后重试") };
      }
      // Retest F P2: a gap already being rechecked or closed is not rechecked again (two clicks made two jobs,
      // and a closed gap went back to RECHECKING).
      if (gap.status === "RECHECKING") return { status: 409, body: errorBody("RECHECK_RUNNING", "这个缺口正在复检，请稍后刷新查看结果") };
      if (gap.status !== "OPEN") return { status: 409, body: errorBody("GAP_CLOSED", "这个缺口已经关闭，不用再复检") };
      const requestIds = Array.isArray(gap.requestIds) ? gap.requestIds.filter((value): value is string => typeof value === "string") : [];
      const running = await upsertGap(tx, {
        id: String(gap.id), gapKey: String(gap.gapKey), kind: String(gap.kind), title: String(gap.title),
        reason: String(gap.reason), impact: String(gap.impact ?? ""), recommendation: String(gap.recommendation ?? ""),
        relatedRequestIds: requestIds, evidence: Array.isArray(gap.evidence) ? gap.evidence : [], status: "RECHECKING",
      });
      const operationId = randomUUID();
      const operation = await createOperation(tx, {
        id: operationId,
        operationType: "gap.recheck",
        input: { gapId: request.params.id, requestIds },
      });
      await enqueueJob(tx, {
        id: randomUUID(), operationId, kind: "gap.recheck", aggregateType: "gap", aggregateId: request.params.id,
        dedupeKey: `gap.recheck:${request.params.id}:${Number(gap.version)}`,
        payload: { gapId: request.params.id, version: running.version }, priority: 8,
      });
      await appendAudit(tx, actor, { action: "gap.recheck", objectType: "gap", objectId: request.params.id, outcome: "SUCCEEDED", details: { operationId } });
      return { status: 202, body: { operationId: operation.id, status: operation.status } };
    }));
    return response(reply, result);
  });
}
