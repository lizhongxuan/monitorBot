import { randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";

import type { AppConfig, SourcePushCredential } from "../../config.ts";
import { recheckConnection } from "../../monitor/connection-recovery.ts";
import { recheckRuleEvent } from "../../monitor/rule-recheck.ts";
import type { Actor } from "../../monitor/domain.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { acceptsPush } from "../../monitor/source-profile.ts";
import {
  assertSourceEventCapacity,
  appendOutboxEvent,
  createOperation,
  enqueueJob,
  insertSourceEvent,
  SourceEventCapacityExceededError,
} from "../../monitor/store/repositories.ts";
import { appendAudit, denyRole, errorBody, idempotent, requestActor, requireRoles, response, requestDigest, storeScope } from "./shared.ts";

interface SourceEventBody {
  requestId: string;
  sourceEventId: string;
  objectType: string;
  objectRef: string;
  happenedAt?: string;
  payload: Record<string, unknown>;
}

interface EventActionBody {
  requestId: string;
  action: "review" | "action" | "silence" | "recover" | "recheck" | "close";
  /** Tool final audit P2-16 (design 7.7): a close that says the alert was a false alarm counts against its rule. */
  falsePositive?: boolean;
  reason: string;
  silenceMinutes?: number;
}

const viewed = `EXISTS (SELECT 1 FROM monitor_event_views r WHERE r.organization_id=event_row.organization_id
  AND r.project_id=event_row.project_id AND r.user_id=$4 AND r.event_id=event_row.id
  AND r.occurrence_count>=event_row.occurrence_count) AS viewed`;

function exposeVerdict(value: unknown): "PASS" | "RISK" | "UNKNOWN" {
  return value === "PASS" || value === "RISK" ? value : "UNKNOWN";
}

function safeExcerpt(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const summary = (value as Record<string, unknown>).summary;
  if (typeof summary !== "string") return null;
  return summary.slice(0, 500);
}

function isLoopbackAddress(value: string): boolean {
  const address = value.toLowerCase();
  return address === "127.0.0.1" || address === "::1" || address.startsWith("::ffff:127.");
}

/**
 * D9 webhook (roles review P2-5): the push credential of an ACTIVE webhook source plugin whose capability is `sourceId`,
 * found in its installing member's scope; its token is the plugin's first key. undefined when there is none (the
 * caller then answers 401 as for any unknown source).
 */
export async function webhookPluginCredential(database: MonitorDatabase, config: AppConfig, sourceId: string, authorization: string): Promise<SourcePushCredential | undefined> {
  if (!authorization.startsWith("Bearer ")) return undefined;
  const { resolveWorkerScopes } = await import("../../worker-scopes.ts");
  const { memberScopes } = await import("../../monitor/member-scope.ts");
  const { readCredentials } = await import("../../monitor/plugins.ts");
  let projects;
  try { projects = resolveWorkerScopes(config); } catch { return undefined; }
  for (const project of projects) {
    // Rereview P2-N9: one cheap look first. A source that is no plugin's (any unknown Bearer on any id) is answered
    // 401 without walking every member and opening their keys.
    const plugin = await database.transaction(project, async (tx) => (await tx.query(`SELECT 1 FROM capabilities
      WHERE organization_id=$1 AND project_id=$2 AND id::text=$3 AND source_ref LIKE 'plugin://%'`, [project.organizationId, project.projectId, sourceId])).rowCount);
    if (!plugin) continue;
    for (const scope of await memberScopes(database, project)) {
    const found = await database.transaction(scope, async (tx) => {
      const p = (await tx.query<{ id: string; needs: string[] }>(`SELECT id, ARRAY(SELECT jsonb_array_elements_text(manifest->'needs')) AS needs FROM monitor_plugins
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND kind='source' AND status='ACTIVE' AND manifest->>'adapter'='webhook'
          AND capability_id::text=$4`, [scope.organizationId, scope.projectId, scope.userId, sourceId])).rows[0];
      if (!p?.needs[0]) return undefined;
      const token = (await readCredentials(tx, config.sessionSecret, p.id).catch(() => ({} as Record<string, string>)))[p.needs[0]];
      return token ? { sourceId, organizationId: scope.organizationId, projectId: scope.projectId, token, credentialRef: `plugin:${p.id}` } as SourcePushCredential : undefined;
    });
    if (found) return found;
    }
  }
  return undefined;
}

function bearerMatches(value: string | undefined, expected: string): boolean {
  if (!value?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(value.slice("Bearer ".length));
  const configured = Buffer.from(expected);
  return supplied.length === configured.length && timingSafeEqual(supplied, configured);
}

export async function registerEventRoutes(app: FastifyInstance, deps: { config: AppConfig; database: MonitorDatabase }): Promise<void> {
  app.post<{ Params: { id: string }; Body: SourceEventBody }>("/api/monitor/sources/:id/events", {
    schema: {
      params: { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } },
      body: {
        type: "object", additionalProperties: false, required: ["requestId", "sourceEventId", "objectType", "objectRef", "payload"],
        properties: {
          requestId: { type: "string", minLength: 8, maxLength: 200 },
          sourceEventId: { type: "string", minLength: 1, maxLength: 200 },
          objectType: { type: "string", minLength: 1, maxLength: 120 },
          objectRef: { type: "string", minLength: 1, maxLength: 500 },
          happenedAt: { type: "string", format: "date-time", maxLength: 80 },
          payload: { type: "object", additionalProperties: true },
        },
      },
    },
  }, async (request, reply) => {
    const authorization = request.headers.authorization;
    const usesSourceCredential = typeof authorization === "string" && authorization.startsWith("Bearer ");
    if (usesSourceCredential) reply.header("Cache-Control", "no-store");
    let actor: Actor;
    let sourceCredential: SourcePushCredential | undefined;
    let authorizationRef: string | undefined;
    if (usesSourceCredential) {
      sourceCredential = deps.config.sourcePushCredentials?.find((item) => item.sourceId === request.params.id);
      // D9 webhook plugin (roles review P2-5): its source is pushed with the plugin's own first key as the bearer.
      if (!sourceCredential) sourceCredential = await webhookPluginCredential(deps.database, deps.config, request.params.id, authorization);
      if (!sourceCredential || !bearerMatches(authorization, sourceCredential.token)) {
        return reply.code(401).send(errorBody("SOURCE_AUTHENTICATION_FAILED", "数据源身份验证失败"));
      }
      if (request.protocol !== "https" && !isLoopbackAddress(request.ip)) {
        return reply.code(403).send(errorBody("SOURCE_TLS_REQUIRED", "数据源推送需要 HTTPS"));
      }
      actor = {
        userId: `source:${sourceCredential.sourceId}`,
        displayName: `数据源 ${sourceCredential.sourceId}`,
        organizationId: sourceCredential.organizationId,
        projectId: sourceCredential.projectId,
        roles: ["operator"],
        authMode: "source",
        csrfToken: "",
      };
      authorizationRef = `source-credential:${sourceCredential.credentialRef}`;
    } else {
      actor = requestActor(request);
      if (!requireRoles(actor, "admin", "operator")) {
        return denyRole(deps.database, actor, reply, { action: "source.event.receive", objectType: "source", objectId: request.params.id });
      }
    }
    const body = request.body;
    if (body.happenedAt && !Number.isFinite(Date.parse(body.happenedAt))) {
      return reply.code(400).send(errorBody("SOURCE_TIMESTAMP_INVALID", "sourceEvent 的 happenedAt 必须是有效时间"));
    }
    try {
      const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
        operationType: "monitor.source.event", requestId: body.requestId, body: { ...body, sourceId: request.params.id },
      }, async () => {
        const sourceResult = await tx.query<{
          id: string;
          sourceType: string;
          objectType: string;
          credentialRef: string | null;
          status: string;
          version: number;
          sourceProfile: unknown;
        }>(
          `SELECT id::text, source_type AS "sourceType", object_type AS "objectType",
                  credential_ref AS "credentialRef", status, version, source_profile AS "sourceProfile"
             FROM capabilities
            WHERE organization_id = $1 AND project_id = $2 AND id = $3
            FOR SHARE`,
          [actor.organizationId, actor.projectId, request.params.id],
        );
        const source = sourceResult.rows[0];
        if (!source || source.status !== "ACTIVE" || !["DATA_SOURCE", "API"].includes(source.sourceType)
          || (sourceCredential && source.credentialRef !== sourceCredential.credentialRef)
          || (source.objectType && source.objectType !== body.objectType)) {
          return { status: 403, body: errorBody("SOURCE_NOT_AUTHORIZED", "数据源未登记、未启用或超出当前范围") };
        }
        if (!acceptsPush(source)) {
          return { status: 409, body: errorBody("SOURCE_PUSH_NOT_SUPPORTED", "该来源登记为只可查询，不接收推送") };
        }
        const event = await insertSourceEvent(tx, {
          sourceId: request.params.id,
          capabilityVersion: Number(source.version),
          sourceEventId: body.sourceEventId,
          eventKey: requestDigest({ sourceId: request.params.id, objectRef: body.objectRef, payload: body.payload }),
          objectRef: body.objectRef,
          ...(body.happenedAt ? { happenedAt: new Date(body.happenedAt) } : {}),
          payload: { ...body.payload, objectType: body.objectType },
        });
        if (!event.inserted) {
          await appendAudit(tx, actor, { action: "source.event.duplicate", objectType: "source_event", objectId: event.id, outcome: "SUCCEEDED", details: { duplicate: true }, ...(authorizationRef ? { authorizationRef } : {}) });
          return { status: 202, body: { sourceEventId: event.id, duplicate: true, status: "RECEIVED" } };
        }
        await assertSourceEventCapacity(tx, deps.config.maxOutstandingSourceEvents ?? 1_000);
        const operationId = randomUUID();
        const operation = await createOperation(tx, {
          id: operationId,
          operationType: "source.event.evaluate",
          input: { sourceEventId: event.id, sourceId: request.params.id },
        });
        await enqueueJob(tx, {
          id: randomUUID(), operationId, kind: "source.event.evaluate", aggregateType: "source_event", aggregateId: event.id,
          dedupeKey: `source.event.evaluate:${event.id}`,
          payload: { sourceEventId: event.id, sourceId: request.params.id, objectType: body.objectType, objectRef: body.objectRef },
          priority: 20,
        });
        await appendAudit(tx, actor, { action: "source.event.receive", objectType: "source_event", objectId: event.id, outcome: "SUCCEEDED", details: { operationId }, ...(authorizationRef ? { authorizationRef } : {}) });
        return { status: 202, body: { sourceEventId: event.id, operationId: operation.id, status: operation.status } };
      }));
      return response(reply, result);
    } catch (error) {
      if (!(error instanceof SourceEventCapacityExceededError)) throw error;
      await deps.database.transaction(storeScope(actor), (tx) => appendAudit(tx, actor, {
        action: "source.event.capacity_rejected",
        objectType: "source",
        objectId: request.params.id,
        outcome: "DENIED",
        details: { reason: "project_capacity_reached", limit: error.limit },
        ...(authorizationRef ? { authorizationRef } : {}),
      }));
      reply.header("Retry-After", "5");
      return reply.code(429).send({
        ...errorBody("SOURCE_EVENT_CAPACITY_REACHED", "当前项目有较多监控任务尚未完成，请稍后重试"),
        retryAfterSeconds: 5,
      });
    }
  });

  app.get("/api/monitor/events", async (request) => {
    const actor = requestActor(request);
    const items = await deps.database.transaction(storeScope(actor), async (tx) => {
      const result = await tx.query<Record<string, unknown>>(
        `SELECT event_row.id, event_row.title, event_row.object_type AS "objectType",
                event_row.severity, COALESCE(verdict.outcome, 'UNKNOWN') AS verdict,
                event_row.status, event_row.version, event_row.last_seen_at AS "observedAt", ${viewed},
                rule_version.version AS "ruleVersion", CASE WHEN $3::boolean THEN ticket.status END AS "ticketStatus", ticket.silenced_until AS "silencedUntil",
                ($3::boolean AND ticket.recovery_reported_at IS NOT NULL AND ticket.status NOT IN ('RESOLVED','CLOSED')) AS "awaitingRecheck",
                COUNT(DISTINCT evidence_row.id)::int AS "evidenceCount"
           FROM monitor_events event_row
           JOIN rule_versions rule_version ON rule_version.organization_id = event_row.organization_id
             AND rule_version.project_id = event_row.project_id AND rule_version.id = event_row.rule_version_id
           LEFT JOIN LATERAL (
             SELECT outcome FROM verdicts v WHERE v.organization_id = event_row.organization_id
               AND v.project_id = event_row.project_id AND v.event_id = event_row.id
             ORDER BY v.created_at DESC LIMIT 1
           ) verdict ON true
           LEFT JOIN evidence evidence_row ON evidence_row.organization_id = event_row.organization_id
             AND evidence_row.project_id = event_row.project_id AND evidence_row.event_id = event_row.id
           LEFT JOIN LATERAL (
             SELECT status, silenced_until, recovery_reported_at FROM tickets t WHERE t.organization_id = event_row.organization_id
               AND t.project_id = event_row.project_id AND t.event_id = event_row.id
             ORDER BY t.created_at DESC LIMIT 1
           ) ticket ON true
          WHERE event_row.organization_id = $1 AND event_row.project_id = $2
          GROUP BY event_row.id, rule_version.version, verdict.outcome, ticket.status, ticket.silenced_until, ticket.recovery_reported_at
          ORDER BY event_row.last_seen_at DESC, event_row.id DESC LIMIT 200`,
        [actor.organizationId, actor.projectId, requireRoles(actor,"admin","operator","reviewer"), actor.userId],
      );
      return result.rows.map((row) => ({ ...row, verdict: exposeVerdict(row.verdict) }));
    });
    return { items };
  });

  app.get<{ Params: { id: string } }>("/api/monitor/events/:id", {
    schema: {
      params: { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    const data = await deps.database.transaction(storeScope(actor), async (tx) => {
      const found = await tx.query<Record<string, unknown>>(
        `SELECT event_row.id, event_row.title, event_row.object_type AS "objectType",
                event_row.severity, COALESCE(verdict.outcome, 'UNKNOWN') AS verdict,
                event_row.status, event_row.version, event_row.last_seen_at AS "observedAt", ${viewed},
                ticket.silenced_until AS "silencedUntil",
                rule_version.version AS "ruleVersion"
           FROM monitor_events event_row
           JOIN rule_versions rule_version ON rule_version.organization_id = event_row.organization_id
             AND rule_version.project_id = event_row.project_id AND rule_version.id = event_row.rule_version_id
           LEFT JOIN LATERAL (SELECT outcome FROM verdicts v WHERE v.organization_id = event_row.organization_id
             AND v.project_id = event_row.project_id AND v.event_id = event_row.id ORDER BY v.created_at DESC LIMIT 1) verdict ON true
           LEFT JOIN LATERAL (
             SELECT silenced_until FROM tickets t WHERE t.organization_id = event_row.organization_id
               AND t.project_id = event_row.project_id AND t.event_id = event_row.id
             ORDER BY t.created_at DESC LIMIT 1
           ) ticket ON true
          WHERE event_row.organization_id = $1 AND event_row.project_id = $2 AND event_row.id = $3`,
        [actor.organizationId, actor.projectId, request.params.id, actor.userId],
      );
      const event = found.rows[0];
      if (!event) return null;
      const verdictRows = await tx.query<Record<string, unknown>>(
          `SELECT v.outcome AS status, v.reason, rule_version.version AS "ruleVersion",
                  v.evidence_ids AS "evidenceIds", v.created_at AS "createdAt"
             FROM verdicts v LEFT JOIN rule_versions rule_version ON rule_version.organization_id = v.organization_id
               AND rule_version.project_id = v.project_id AND rule_version.id = v.rule_version_id
            WHERE v.organization_id = $1 AND v.project_id = $2 AND v.event_id = $3
            ORDER BY v.created_at DESC`, [actor.organizationId, actor.projectId, request.params.id]);
      const evidenceRows = await tx.query<Record<string, unknown>>(
          `SELECT id, source_id AS source, source_ref AS "sourceRef", observed_at AS "observedAt",
                  captured_at AS "capturedAt", content, content_sha256 AS "contentHash"
             FROM evidence WHERE organization_id = $1 AND project_id = $2 AND event_id = $3
            ORDER BY observed_at DESC LIMIT 100`, [actor.organizationId, actor.projectId, request.params.id]);
      // Viewers can inspect the event and evidence, but the ticket, follow-up
      // notes, internal actors and delivery history belong to the handling team.
      const ticketRows = requireRoles(actor, "admin", "operator", "reviewer")
        ? await tx.query<Record<string, unknown>>(
          `SELECT id, title, status, assignee_user_id AS assignee, version, silenced_until AS "silencedUntil",
                  opened_at AS "createdAt", updated_at AS "updatedAt", recovery_reported_at AS "recoveryReportedAt"
             FROM tickets WHERE organization_id = $1 AND project_id = $2 AND event_id = $3
            ORDER BY created_at DESC LIMIT 1`, [actor.organizationId, actor.projectId, request.params.id])
        : undefined;
      const ticket = ticketRows?.rows[0] ?? null;
      let notifications: Record<string, unknown>[] = [];
      let actions: Record<string, unknown>[] = [];
      if (ticket) {
        const notices = await tx.query<Record<string, unknown>>(
            `SELECT id, ticket_id AS "ticketId", summary, status, created_at AS "createdAt", sent_at AS "sentAt"
               FROM notifications WHERE organization_id = $1 AND project_id = $2 AND ticket_id = $3
              ORDER BY created_at DESC LIMIT 100`, [actor.organizationId, actor.projectId, ticket.id]);
        const ticketActions = await tx.query<Record<string, unknown>>(
            `SELECT id, action, comment AS reason, user_id AS "actorName", created_at AS "createdAt"
               FROM ticket_actions WHERE organization_id = $1 AND project_id = $2 AND ticket_id = $3
              ORDER BY created_at DESC LIMIT 100`, [actor.organizationId, actor.projectId, ticket.id]);
        notifications = notices.rows.map((row) => ({
          id: row.id, eventId: request.params.id,
          title: safeExcerpt(row.summary) ?? "监控异常通知",
          status: row.status === "SENDING" ? "PENDING" : row.status,
          createdAt: row.createdAt,
        }));
        actions = ticketActions.rows;
        if(actor.authMode==="local"){
          actions=actions.map(row=>({...row,actorName:row.actorName===actor.userId?"我":"系统"}));
          ticket.assignee="我";
        }
      }
      const evidence = evidenceRows.rows.map((row) => ({
        id: row.id,
        title: `证据 ${String(row.contentHash ?? "").slice(0, 12)}`,
        source: row.source,
        observedAt: row.observedAt,
        version: null,
        excerpt: safeExcerpt(row.content),
      }));
      return {
        event: { ...event, verdict: exposeVerdict(event.verdict), evidenceCount: evidence.length },
        verdicts: verdictRows.rows,
        evidence,
        ticket,
        notifications,
        actions,
      };
    });
    if (!data) return reply.code(404).send(errorBody("NOT_FOUND", "异常不存在或不可见", request.id));
    return data;
  });

  // A stale open must not acknowledge a more recent occurrence of the same alert.
  app.post<{ Params: { id: string }; Body: { version: number } }>("/api/monitor/events/:id/view", {
    schema: {
      params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
      body: { type: "object", additionalProperties: false, required: ["version"], properties: { version: { type: "integer", minimum: 1 } } },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    const result = await deps.database.transaction(storeScope(actor), tx => tx.query(
      `INSERT INTO monitor_event_views (organization_id, project_id, user_id, event_id, occurrence_count)
       SELECT organization_id, project_id, $3, id, occurrence_count FROM monitor_events
       WHERE organization_id=$1 AND project_id=$2 AND id=$4 AND version=$5
       ON CONFLICT (organization_id, project_id, user_id, event_id) DO UPDATE
       SET occurrence_count=GREATEST(monitor_event_views.occurrence_count, EXCLUDED.occurrence_count),
           viewed_at=CASE WHEN monitor_event_views.occurrence_count < EXCLUDED.occurrence_count THEN clock_timestamp() ELSE monitor_event_views.viewed_at END`,
      [actor.organizationId, actor.projectId, actor.userId, request.params.id, request.body.version],
    ));
    if (!result.rowCount) return reply.code(409).send(errorBody("EVENT_CHANGED", "异常已更新或不可见，请刷新详情。", request.id));
    return { viewed: true };
  });

  app.post<{ Params: { id: string }; Body: EventActionBody }>("/api/monitor/events/:id/actions", {
    schema: {
      params: { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } },
      body: { type: "object", additionalProperties: false, required: ["requestId", "action", "reason"], properties: { requestId: { type: "string", minLength: 8, maxLength: 200 }, action: { type: "string", enum: ["review", "action", "silence", "recover", "recheck", "close"] }, reason: { type: "string", minLength: 1, maxLength: 2_000 }, silenceMinutes: { type: "integer", minimum: 1, maximum: 10_080 }, falsePositive: { type: "boolean" } } },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "event.action", objectType: "event", objectId: request.params.id });
    const body = request.body;
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.event.action", requestId: body.requestId, body: { ...body, eventId: request.params.id },
    }, async () => {
      const event = await tx.query<{ id: string; status: string; objectType: string }>(
        `SELECT id, status, object_type AS "objectType" FROM monitor_events WHERE organization_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE`,
        [actor.organizationId, actor.projectId, request.params.id],
      );
      if (!event.rowCount) return { status: 404, body: errorBody("NOT_FOUND", "异常不存在或不可见") };
      const ticketResult = await tx.query<{ id: string; version: number; status: string; recoveryReportedAt: Date | null; silencedFromStatus: string | null; silencedFromEventStatus: string | null }>(
        `SELECT id, version, status, recovery_reported_at AS "recoveryReportedAt", silenced_from_status AS "silencedFromStatus",
                silenced_from_event_status AS "silencedFromEventStatus"
           FROM tickets WHERE organization_id = $1 AND project_id = $2 AND event_id = $3
          ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`, [actor.organizationId, actor.projectId, request.params.id]);
      const ticket = ticketResult.rows[0];
      if (!ticket) return { status: 409, body: errorBody("TICKET_MISSING", "这条异常还没有工单，不能记录处置") };
      const isConnection = event.rows[0]!.objectType === "connection_attempt";
      if (!body.reason.trim()) return { status: 422, body: errorBody("REASON_REQUIRED", "请填写处置说明") };
      const ended = ["RESOLVED", "CLOSED"].includes(ticket.status);
      // Retest F P2: an ended ticket takes no action at all (a 已查看 / 开始处理 reopened it and counted it closed twice).
      if (ended) {
        return { status: 409, body: errorBody("TICKET_NOT_ACTIVE", isConnection ? "该连接工单已结束" : "该工单已结束") };
      }
      // PA-14: a person reports recovery; only a recheck with the original version closes the ticket as recovered.
      if (body.action === "recheck" || body.action === "recover") {
        const eventId = request.params.id;
        if (body.action === "recheck" && !ticket.recoveryReportedAt) {
          return { status: 409, body: errorBody("RECOVERY_REPORT_REQUIRED", "请先在工单中报告恢复，再复评") };
        }
        const result = body.action === "recheck"
          ? await (isConnection ? recheckConnection : recheckRuleEvent)(tx, eventId, ticket.id) : null;
        if (body.action === "recheck" && !result) {
          return { status: 409, body: errorBody("RECOVERY_BINDING_MISSING", "无法确认原规则和采集版本，工单继续跟进") };
        }
        const pass = result?.outcome === "PASS";
        const status = pass ? "RESOLVED" : ticket.status === "SILENCED" ? "SILENCED" : "IN_PROGRESS";
        const scope = [actor.organizationId, actor.projectId];
        await tx.query(
          `UPDATE tickets SET version=version+1, updated_at=now(), status=$4,
             recovery_reported_at=CASE WHEN $5 THEN NULL WHEN $6 THEN now() ELSE recovery_reported_at END,
             resolved_at=CASE WHEN $5 THEN now() ELSE resolved_at END,
             silenced_until=CASE WHEN $5 THEN NULL ELSE silenced_until END,
             silenced_from_status=CASE WHEN $5 THEN NULL ELSE silenced_from_status END,
             silenced_from_event_status=CASE WHEN $5 THEN NULL ELSE silenced_from_event_status END
            WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
          [...scope, ticket.id, status, pass, body.action === "recover"],
        );
        if (pass) {
          await tx.query(
            `UPDATE monitor_events SET status='RESOLVED', updated_at=now(), version=version+1
              WHERE organization_id=$1 AND project_id=$2 AND id=$3`, [...scope, eventId],
          );
        }
        const actionId = randomUUID();
        await tx.query(
          `INSERT INTO ticket_actions (id, organization_id, project_id, ticket_id, user_id, action, comment, expected_version)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [actionId, ...scope, ticket.id, actor.userId, result ? "RECHECK" : "REPORT_RECOVERY",
            result ? body.reason.trim() + " · " + result.reason : body.reason.trim(), ticket.version],
        );
        await appendAudit(tx, actor, {
          action: (isConnection ? "connection." : "event.") + body.action, objectType: "event", objectId: eventId, outcome: "SUCCEEDED",
          details: { ticketId: ticket.id, actionId, status, ...result },
        });
        return { status: 201, body: { id: actionId, ticketId: ticket.id, status, ...result } };
      }
      if (body.action === "silence" && ["RESOLVED", "CLOSED"].includes(ticket.status)) {
        return { status: 409, body: errorBody("TICKET_NOT_ACTIVE", "已恢复或关闭的工单不能静默") };
      }
      const silenceUntil = body.action === "silence"
        ? new Date(Date.now() + (body.silenceMinutes ?? 60) * 60_000)
        : null;
      const restoreStatus = ticket.status === "SILENCED" ? ticket.silencedFromStatus ?? "OPEN" : ticket.status;
      const restoreEventStatus = ticket.status === "SILENCED"
        ? ticket.silencedFromEventStatus ?? "OPEN"
        : event.rows[0]!.status === "ACKNOWLEDGED" ? "ACKNOWLEDGED" : "OPEN";
      // "close" ends a ticket that did not recover (for example a false alarm); it never reads as recovered.
      const actionMap = { review: "ACKNOWLEDGE", action: "START", silence: "SILENCE", close: "CLOSE" } as const;
      const statusMap = { review: "ACKNOWLEDGED", action: "IN_PROGRESS", silence: "SILENCED", close: "CLOSED" } as const;
      await tx.query(
        `UPDATE tickets SET status = $4, version = version + 1, updated_at = now(),
                resolved_at = CASE WHEN $4 = 'RESOLVED' THEN now() ELSE resolved_at END,
                silenced_until = $6,
                silenced_from_status = CASE WHEN $4 = 'SILENCED' THEN $7 ELSE NULL END,
                silenced_from_event_status = CASE WHEN $4 = 'SILENCED' THEN $8 ELSE NULL END
          WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND version = $5`,
        [actor.organizationId, actor.projectId, ticket.id, statusMap[body.action], ticket.version,
          silenceUntil, silenceUntil ? restoreStatus : null, silenceUntil ? restoreEventStatus : null],
      );
      const actionId = randomUUID();
      await tx.query(
        `INSERT INTO ticket_actions (id, organization_id, project_id, ticket_id, user_id, action, comment, expected_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [actionId, actor.organizationId, actor.projectId, ticket.id, actor.userId, actionMap[body.action], body.reason.trim(), ticket.version],
      );
      if (body.action !== "action") {
        await tx.query(
          `UPDATE monitor_events SET status = $4, version = version + 1, updated_at = now()
            WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
          // An event has no CLOSED state: it leaves the active list, the CLOSED ticket says why.
          [actor.organizationId, actor.projectId, request.params.id, body.action === "close" ? "RESOLVED" : statusMap[body.action]],
        );
      }
      // Tool final audit P2-16: every close counts on the event's rule, a false alarm also as one (its false-positive rate).
      if (body.action === "close") await tx.query(`UPDATE rules r SET closed_events=closed_events+1,false_positives=false_positives+$4::int
        FROM monitor_events e JOIN rule_versions rv ON rv.organization_id=e.organization_id AND rv.project_id=e.project_id AND rv.id=e.rule_version_id
        WHERE e.organization_id=$1 AND e.project_id=$2 AND e.id=$3 AND r.organization_id=rv.organization_id AND r.project_id=rv.project_id AND r.id=rv.rule_id`,
        [actor.organizationId, actor.projectId, request.params.id, body.falsePositive === true ? 1 : 0]);
      let silencedNotificationCount = 0;
      if (body.action === "silence") {
        await enqueueJob(tx, {
          id: randomUUID(),
          kind: "ticket.silence.expire",
          aggregateType: "ticket",
          aggregateId: ticket.id,
          dedupeKey: `ticket.silence.expire:${ticket.id}:${silenceUntil!.toISOString()}`,
          payload: { ticketId: ticket.id, eventId: request.params.id, silencedUntil: silenceUntil!.toISOString() },
          availableAt: silenceUntil!,
          priority: 1,
        });
        const silenced = await tx.query<{ id: string }>(
          `UPDATE notifications SET status = 'SILENCED', delivery_ref = NULL, last_error = NULL, updated_at = now()
            WHERE organization_id = $1 AND project_id = $2 AND ticket_id = $3 AND status = 'PENDING'
            RETURNING id`,
          [actor.organizationId, actor.projectId, ticket.id],
        );
        silencedNotificationCount = silenced.rowCount ?? silenced.rows.length;
        for (const notification of silenced.rows) {
          await appendOutboxEvent(tx, {
            eventType: "monitor.notification.silenced",
            aggregateType: "notification",
            aggregateId: notification.id,
            dedupeKey: `notification.silenced:${notification.id}`,
            payload: { notificationId: notification.id, status: "SILENCED" },
          });
          await appendAudit(tx, actor, {
            action: "notification.delivery.silenced",
            objectType: "notification",
            objectId: notification.id,
            outcome: "SUCCEEDED",
            details: { cause: "event.silence" },
          });
        }
      }
      await appendAudit(tx, actor, {
        action: `event.${body.action}`,
        objectType: "event",
        objectId: request.params.id,
        outcome: "SUCCEEDED",
        details: { ticketId: ticket.id, actionId, ...(body.action === "silence" ? { silencedNotificationCount, silenceMinutes: body.silenceMinutes ?? 60, silencedUntil: silenceUntil!.toISOString() } : {}) },
      });
      return { status: 201, body: { id: actionId, ticketId: ticket.id, status: statusMap[body.action], ...(silenceUntil ? { silencedUntil: silenceUntil.toISOString() } : {}) } };
    }));
    return response(reply, result);
  });
}
