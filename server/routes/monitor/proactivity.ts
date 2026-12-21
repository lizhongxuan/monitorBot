import { reviewExport, type ExportReview } from "../../monitor/export-review.ts";
import type { AttendancePlan } from "../../monitor/attendance-copy.ts";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import { revokeGrantAndCancelQueued } from "../../monitor/authorization.ts";
import {
  applyReplyResolution,
  DELIVERY_ITEM_KINDS,
  DELIVERY_ITEM_STATUSES,
  listDeliveryItems,
  upsertDeliveryItem,
  type ApplyReplyResolutionInput,
  type UpsertDeliveryItemInput,
} from "../../monitor/delivery-graph.ts";
import {
  EXPERT_OUTCOME_VERDICTS,
  EXPERT_VERSION_STATUSES,
  getActiveExpert,
  recordExpertOutcome,
  registerExpertVersion,
  validateDevTradeoffReport,
  type DevExpertValidationEnv,
  type DevTradeoffReport,
  type ExpertManifest,
  type ExpertOutcomeVerdict,
  type ExpertVersionRow,
  type ExpertVersionStatus,
  type ExpertVersionView,
} from "../../monitor/dev-expert.ts";
import {
  correctEventInPlace,
  reconstructJudgmentTimeline,
  type CorrectEventInPlaceInput,
} from "../../monitor/explain-judgment.ts";
import {
  bindAttendancePlan, IMPACT_LINK_STATUSES,
  IMPACT_TARGET_KINDS,
  listImpactLinks,
  propagateFactChange,
  type ImpactLinkStatus,
  type ImpactTargetKind,
  type PropagateFactChangeInput,
} from "../../monitor/impact-graph.ts";
import {
  evaluateCandidateImprovement,
  listDefectRecords,
  respondToImprovementSuggestion,
  type DefectCategory,
  type DefectStatus,
  type EvaluateCandidateInput,
} from "../../monitor/improvement-loop.ts";
import {
  inboxOriginal, listPendingTriage,
  reassignInboxItem,
  todayAttention,
  type ReassignInboxItemInput,
} from "../../monitor/inbox-triage.ts";
import {
  createResourceSyncGrant,
  readActiveItemRecords,
  revokeSyncGrant,
  type CreateResourceSyncGrantInput,
} from "../../monitor/item-sync.ts";
import {
  EXPOSURE_TARGET_TYPES,
  listMemoryExposures,
  type ExposureTargetType,
} from "../../monitor/memory/memory-provenance.ts";
import {
  grantOnceException,
  listActiveConstraints,
  OWNER_CONSTRAINT_KINDS,
  OWNER_CONSTRAINT_SCOPE_TYPES,
  recordConstraint,
  revokeConstraint,
  type OwnerConstraintKind,
  type OwnerConstraintScopeType,
  type RecordConstraintInput,
} from "../../monitor/owner-constraints.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreScope, StoreTransaction } from "../../monitor/store/types.ts";
import {
  CommitmentNotReadyError,
  upsertCommitment,
  type TaskCommitmentRow,
  type UpsertCommitmentInput,
} from "../../monitor/task-commitments.ts";
import { denyRole, errorBody, requestActor, requireRoles, storeScope } from "./shared.ts";
import { strictKeys } from "./tasks.ts";

type Deps = { config: AppConfig; database: MonitorDatabase };

const uuid = { type: "string", format: "uuid" };
const idParams = { type: "object", required: ["id"], properties: { id: uuid } };
const short = (max: number) => ({ type: "string", minLength: 1, maxLength: max });

const COMMITMENT_STATUSES = [
  "queued",
  "running",
  "waiting_evidence",
  "waiting_owner",
  "paused",
  "done",
  "stopped",
  "failed",
] as const;

function toExpertView(row: ExpertVersionRow): ExpertVersionView {
  return {
    id: row.id,
    slug: row.slug,
    version: row.version,
    status: row.status,
    manifest: row.manifest,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    disabledAt: row.disabled_at ? (row.disabled_at instanceof Date ? row.disabled_at.toISOString() : String(row.disabled_at)) : null,
    disableReason: row.disable_reason,
  };
}

export async function registerProactivityRoutes(app: FastifyInstance, { database }: Deps) {
  await app.register(async (routes) => {
    routes.addHook("preHandler", async (request, reply) => {
      const actor = requestActor(request);
      reply.header("Cache-Control", "no-store");
      if (!requireRoles(actor, "operator", "admin", "reviewer")) {
        return denyRole(database, actor, reply, { action: "proactivity.access", objectType: "proactivity" });
      }
    });

    const withTx = <T>(
      request: Parameters<typeof requestActor>[0],
      work: (tx: StoreTransaction, scope: StoreScope) => Promise<T>,
    ): Promise<T> => {
      const scope = storeScope(requestActor(request));
      return database.transaction(scope, (t) => work(t, scope));
    };

    // ----- Owner Constraints (OPT-01 / OPT-02) -----

    routes.get<{
      Querystring: { kind?: OwnerConstraintKind; scopeType?: OwnerConstraintScopeType; scopeRef?: string };
    }>("/api/monitor/constraints", {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            kind: { type: "string", enum: [...OWNER_CONSTRAINT_KINDS] },
            scopeType: { type: "string", enum: [...OWNER_CONSTRAINT_SCOPE_TYPES] },
            scopeRef: { type: "string", maxLength: 200 },
          },
        },
      },
    }, async (request) => {
      const items = await withTx(request, (tx, scope) => listActiveConstraints(tx, scope, request.query));
      return { items };
    });

    routes.post<{ Body: RecordConstraintInput }>("/api/monitor/constraints", {
      preValidation: strictKeys([
        "kind",
        "scopeType",
        "scopeRef",
        "subject",
        "quote",
        "chatId",
        "turnId",
        "expiresAt",
        "exceptionOnceRef",
      ]),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["kind", "scopeType", "subject"],
          properties: {
            kind: { type: "string", enum: [...OWNER_CONSTRAINT_KINDS] },
            scopeType: { type: "string", enum: [...OWNER_CONSTRAINT_SCOPE_TYPES] },
            scopeRef: { type: "string", maxLength: 200 },
            subject: short(240),
            quote: { type: "string", maxLength: 240 },
            chatId: { anyOf: [uuid, { type: "null" }] },
            turnId: { anyOf: [uuid, { type: "null" }] },
            expiresAt: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
            exceptionOnceRef: { anyOf: [short(200), { type: "null" }] },
          },
        },
      },
    }, async (request, reply) => {
      const result = await withTx(request, (tx, scope) => recordConstraint(tx, scope, request.body));
      if (!result.saved) {
        return reply.code(503).send(errorBody("CONSTRAINT_STORAGE_UNVERIFIED", result.error));
      }
      return reply.code(201).send(result);
    });

    routes.post<{ Params: { id: string } }>("/api/monitor/constraints/:id/revoke", {
      schema: { params: idParams },
    }, async (request, reply) => {
      const constraint = await withTx(request, (tx, scope) => revokeConstraint(tx, scope, request.params.id));
      if (!constraint) {
        return reply.code(404).send(errorBody("NOT_FOUND", "约束不存在或不可见。"));
      }
      return { constraint };
    });

    routes.post<{ Params: { id: string }; Body: { exceptionRef: string } }>("/api/monitor/constraints/:id/allow-once", {
      preValidation: strictKeys(["exceptionRef"]),
      schema: {
        params: idParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["exceptionRef"],
          properties: { exceptionRef: short(200) },
        },
      },
    }, async (request, reply) => {
      const constraint = await withTx(request, (tx, scope) =>
        grantOnceException(tx, scope, request.params.id, request.body.exceptionRef),
      );
      if (!constraint) {
        return reply.code(404).send(errorBody("NOT_FOUND", "约束不存在或已失效。"));
      }
      return { constraint };
    });

    // ----- Grant Revoke + Cancel Queued (OPT-04) -----

    routes.post<{ Params: { id: string }; Body: { reason?: string } }>("/api/monitor/grants/:id/revoke-and-cancel", {
      preValidation: strictKeys(["reason"]),
      schema: {
        params: idParams,
        body: {
          type: "object",
          additionalProperties: false,
          properties: { reason: short(200) },
        },
      },
    }, async (request) => {
      return withTx(request, (tx, scope) =>
        revokeGrantAndCancelQueued(tx, scope, request.params.id, request.body?.reason),
      );
    });

    // ----- Task Commitments (OPT-03) -----

    routes.get<{ Params: { id: string }; Querystring: { taskRevision?: number } }>("/api/monitor/tasks/:id/commitments", {
      schema: {
        params: idParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { taskRevision: { type: "integer", minimum: 1 } },
        },
      },
    }, async (request) => {
      const items = await withTx(request, async (tx, scope) => {
        const params: unknown[] = [scope.organizationId, scope.projectId, scope.userId, request.params.id];
        let revisionClause = "";
        if (request.query.taskRevision !== undefined) {
          params.push(request.query.taskRevision);
          revisionClause = ` AND task_revision = $${params.length}`;
        }
        const rows = (
          await tx.query<TaskCommitmentRow>(
            `SELECT id,
                    task_id AS "taskId",
                    task_revision AS "taskRevision",
                    step_key AS "stepKey",
                    title,
                    status,
                    executor,
                    depends_on AS "dependsOn",
                    waiting_for AS "waitingFor",
                    source_verified AS "sourceVerified",
                    permission_verified AS "permissionVerified",
                    schedule_verified AS "scheduleVerified",
                    last_progress_at AS "lastProgressAt",
                    next_check_at AS "nextCheckAt",
                    latest_action_at AS "latestActionAt",
                    stop_at AS "stopAt",
                    budget_left AS "budgetLeft",
                    stop_reason AS "stopReason",
                    deadline_plan AS "deadlinePlan",
                    created_at AS "createdAt",
                    updated_at AS "updatedAt"
               FROM monitor_task_commitments
              WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
                AND task_id = $4${revisionClause}
              ORDER BY task_revision DESC, created_at ASC, step_key ASC`,
            params,
          )
        ).rows;
        return rows;
      });
      return { items };
    });

    routes.post<{ Params: { id: string }; Body: Omit<UpsertCommitmentInput, "taskId"> }>(
      "/api/monitor/tasks/:id/commitments",
      {
        preValidation: strictKeys([
          "taskRevision",
          "stepKey",
          "title",
          "status",
          "executor",
          "dependsOn",
          "waitingFor",
          "sourceVerified",
          "permissionVerified",
          "scheduleVerified",
          "lastProgressAt",
          "nextCheckAt",
          "latestActionAt",
          "stopAt",
          "budgetLeft",
          "stopReason",
          "deadlinePlan",
        ]),
        schema: {
          params: idParams,
          body: {
            type: "object",
            additionalProperties: false,
            required: ["stepKey", "title"],
            properties: {
              taskRevision: { type: "integer", minimum: 1 },
              stepKey: short(120),
              title: short(240),
              status: { type: "string", enum: [...COMMITMENT_STATUSES] },
              executor: { anyOf: [{ type: "string", maxLength: 120 }, { type: "null" }] },
              dependsOn: { type: "array", items: short(120) },
              waitingFor: { anyOf: [{ type: "string", maxLength: 240 }, { type: "null" }] },
              sourceVerified: { type: "boolean" },
              permissionVerified: { type: "boolean" },
              scheduleVerified: { type: "boolean" },
              lastProgressAt: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
              nextCheckAt: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
              latestActionAt: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
              stopAt: { anyOf: [{ type: "string", maxLength: 64 }, { type: "null" }] },
              budgetLeft: { type: "integer", minimum: 0 },
              stopReason: { anyOf: [{ type: "string", maxLength: 240 }, { type: "null" }] },
              deadlinePlan: {},
            },
          },
        },
      },
      async (request, reply) => {
        try {
          if (["watch","execution"].includes(request.body.stepKey.trim()))
            return reply.code(409).send(errorBody("SCHEDULE_RECEIPT","定时记录由实际检查安排更新。"));
          const commitment = await withTx(request, async (tx, scope) => {
            const exists = (
              await tx.query<{ id: string; revision:number }>(
                `SELECT id, revision FROM monitor_tasks
                  WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4 FOR UPDATE`,
                [scope.organizationId, scope.projectId, scope.userId, request.params.id],
              )
            ).rows[0];
            if (!exists) return null;
            if (request.body.taskRevision!==undefined && request.body.taskRevision!==exists.revision)
              throw new CommitmentNotReadyError(request.body.stepKey,["task_revision_changed"]);
            return upsertCommitment(tx, scope, { ...request.body, taskRevision:exists.revision, taskId: request.params.id });
          });
          if (!commitment) {
            return reply.code(404).send(errorBody("NOT_FOUND", "任务不存在或不可见。"));
          }
          return reply.code(201).send({ commitment });
        } catch (err) {
          if (err instanceof CommitmentNotReadyError) {
            return reply.code(409).send({
              ...errorBody("COMMITMENT_NOT_READY", err.message),
              missing: err.missing,
            });
          }
          throw err;
        }
      },
    );

    // ----- Explain Judgment & In-Place Event Correction (OPT-08) -----

    routes.get<{
      Params: { id: string };
      Querystring: { memberKey: string; collectorId?: string; deadlineAt?: string };
    }>("/api/monitor/local-cases/:id/explain", {
      schema: {
        params: idParams,
        querystring: {
          type: "object",
          additionalProperties: false,
          required: ["memberKey"],
          properties: {
            memberKey: short(200),
            collectorId: short(200),
            deadlineAt: { type: "string", maxLength: 64 },
          },
        },
      },
    }, async (request, reply) => {
      try {
        const explanation = await withTx(request, (tx, scope) =>
          reconstructJudgmentTimeline(tx, scope, {
            caseId: request.params.id,
            memberKey: request.query.memberKey,
            ...(request.query.collectorId !== undefined ? { collectorId: request.query.collectorId } : {}),
            ...(request.query.deadlineAt !== undefined ? { deadlineAt: request.query.deadlineAt } : {}),
          }),
        );
        return { explanation };
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Local case not found")) {
          return reply.code(404).send(errorBody("NOT_FOUND", "本地案件不存在或不可见。"));
        }
        throw err;
      }
    });

    routes.post<{
      Params: { id: string; eventId: string };
      Body: CorrectEventInPlaceInput;
    }>("/api/monitor/local-cases/:id/events/:eventId/correct", {
      preValidation: strictKeys(["correctedNotice", "reason", "replacementEventId"]),
      schema: {
        params: {
          type: "object",
          required: ["id", "eventId"],
          properties: { id: uuid, eventId: uuid },
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["correctedNotice", "reason", "replacementEventId"],
          properties: {
            correctedNotice: short(1000),
            reason: short(300),
            replacementEventId: uuid,
          },
        },
      },
    }, async (request, reply) => {
      const outcome = await withTx(request, async (tx, scope) => {
        const existing = (
          await tx.query<{ id: string; superseded_at: Date | null }>(
            `SELECT id, superseded_at
               FROM monitor_local_events
              WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
                AND case_id = $4 AND id = $5`,
            [scope.organizationId, scope.projectId, scope.userId, request.params.id, request.params.eventId],
          )
        ).rows[0];
        if (!existing) return { kind: "not_found" as const };
        if (existing.superseded_at) return { kind: "already_superseded" as const };
        const correction = await correctEventInPlace(tx, scope, request.params.eventId, request.body);
        return { kind: "ok" as const, correction };
      });
      if (outcome.kind === "not_found") {
        return reply.code(404).send(errorBody("NOT_FOUND", "事件不存在或不可见。"));
      }
      if (outcome.kind === "already_superseded") {
        return reply.code(409).send(errorBody("ALREADY_SUPERSEDED", "该事件已被更正。"));
      }
      return { correction: outcome.correction };
    });

    // ----- Memory Exposures (OPT-10) -----

    routes.get<{
      Querystring: { targetType: ExposureTargetType; targetId: string };
    }>("/api/monitor/memory/exposures", {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          required: ["targetType", "targetId"],
          properties: {
            targetType: { type: "string", enum: [...EXPOSURE_TARGET_TYPES] },
            targetId: uuid,
          },
        },
      },
    }, async (request) => {
      const items = await withTx(request, (tx, scope) =>
        listMemoryExposures(tx, scope, request.query.targetType, request.query.targetId),
      );
      return { items };
    });

    // ----- Read-Only Developer Experts (OPT-11) -----

    routes.get<{ Querystring: { slug?: string } }>("/api/monitor/experts", {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { slug: short(80) },
        },
      },
    }, async (request) => {
      return withTx(request, async (tx, scope) => {
        if (request.query.slug) {
          const expert = await getActiveExpert(tx, scope, request.query.slug);
          return { expert, items: expert ? [expert] : [] };
        }
        const rows = (
          await tx.query<ExpertVersionRow>(
            `SELECT * FROM monitor_expert_versions
              WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
                AND status = 'active'
              ORDER BY slug ASC, version DESC`,
            [scope.organizationId, scope.projectId, scope.userId],
          )
        ).rows;
        return { items: rows.map(toExpertView) };
      });
    });

    routes.post<{ Body: { manifest: ExpertManifest; status?: ExpertVersionStatus } }>("/api/monitor/experts/register", {
      preValidation: strictKeys(["manifest", "status"]),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["manifest"],
          properties: {
            manifest: {
              type: "object",
              required: ["slug", "version"],
              properties: {
                slug: short(80),
                version: { type: "integer", minimum: 1 },
              },
            },
            status: { type: "string", enum: [...EXPERT_VERSION_STATUSES] },
          },
        },
      },
    }, async (request, reply) => {
      const expert = await withTx(request, (tx, scope) =>
        registerExpertVersion(tx, scope, request.body.manifest, request.body.status),
      );
      return reply.code(201).send({ expert });
    });

    routes.post<{
      Params: { id: string };
      Body: { reportTurnId?:string; taskId?: string | null; verdict: ExpertOutcomeVerdict; modificationNote?: string | null; followUpResult?: string | null };
    }>("/api/monitor/experts/:id/outcomes", {
      preValidation: strictKeys(["reportTurnId","taskId", "verdict", "modificationNote", "followUpResult"]),
      schema: {
        params: idParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["verdict"],
          properties: {
            taskId: { anyOf: [uuid, { type: "null" }] },
            reportTurnId:uuid,
            verdict: { type: "string", enum: [...EXPERT_OUTCOME_VERDICTS] },
            modificationNote: { anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }] },
            followUpResult: { anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }] },
          },
        },
      },
    }, async (request, reply) => {
      const result = await withTx(request, async (tx, scope) => {
        const exists = (
          await tx.query<{ id: string }>(
            `SELECT id FROM monitor_expert_versions
              WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4`,
            [scope.organizationId, scope.projectId, scope.userId, request.params.id],
          )
        ).rows[0];
        if (!exists) return null;
        return recordExpertOutcome(tx, scope, {
          expertVersionId: request.params.id,
          ...(request.body.reportTurnId ? {reportTurnId:request.body.reportTurnId}:{}),
          verdict: request.body.verdict,
          ...(request.body.taskId !== undefined ? { taskId: request.body.taskId } : {}),
          ...(request.body.modificationNote !== undefined ? { modificationNote: request.body.modificationNote } : {}),
          ...(request.body.followUpResult !== undefined ? { followUpResult: request.body.followUpResult } : {}),
        });
      });
      if (!result) {
        return reply.code(404).send(errorBody("NOT_FOUND", "专家版本不存在或不可见。"));
      }
      return reply.code(201).send({ outcome: result });
    });

    routes.post<{Params:{id:string};Body:{result:string}}>("/api/monitor/expert-outcomes/:id/observation",{
      schema:{params:idParams,body:{type:"object",additionalProperties:false,required:["result"],properties:{result:short(500)}}}
    },async(request,reply)=>{
      const observation=await withTx(request,async(tx,scope)=>(await tx.query(`UPDATE monitor_expert_outcomes
        SET follow_up_result=$5,observed_at=coalesce(observed_at,clock_timestamp())
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4
          AND verdict<>'rejected' AND (follow_up_result IS NULL OR follow_up_result=$5)
        RETURNING report_turn_id,verdict,follow_up_result,observed_at`,
        [scope.organizationId,scope.projectId,scope.userId,request.params.id,request.body.result])).rows[0]);
      return observation??reply.code(409).send(errorBody("STALE","没有可补记效果的决定。"));
    });

    routes.post<{ Body: { report: DevTradeoffReport; env: DevExpertValidationEnv } }>(
      "/api/monitor/experts/validate-report",
      {
        preValidation: strictKeys(["report", "env"]),
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            required: ["report", "env"],
            properties: {
              report: { type: "object" },
              env: { type: "object" },
            },
          },
        },
      },
      async (request) => {
        return validateDevTradeoffReport(request.body.report, request.body.env);
      },
    );

    routes.post<{Params:{id:string};Body:ExportReview}>("/api/monitor/tasks/:id/export-review",{
      schema:{params:idParams,body:{type:"object",additionalProperties:false,
        required:["revision","originalId","sampleId","column","questionKey","mode","codeVersion"],
        properties:{revision:{type:"integer",minimum:1},originalId:uuid,sampleId:uuid,column:short(180),
          questionKey:short(120),mode:{enum:["review","repair_copy"]},codeVersion:short(120)}}}
    },async request=>withTx(request,tx=>reviewExport(tx,request.params.id,request.body)));

    // ----- Multi-Artifact Delivery Graph (OPT-12) -----

    routes.get<{ Params: { id: string } }>("/api/monitor/tasks/:id/delivery-items", {
      schema: { params: idParams },
    }, async (request) => {
      const items = await withTx(request, (tx, scope) => listDeliveryItems(tx, scope, request.params.id));
      return { items };
    });

    routes.post<{ Params: { id: string }; Body: Omit<UpsertDeliveryItemInput, "taskId"> }>(
      "/api/monitor/tasks/:id/delivery-items",
      {
        preValidation: strictKeys([
          "itemKey",
          "kind",
          "ownerRef",
          "ownerRole",
          "versionHash",
          "dependsOn",
          "status",
          "evidence",
          "draftPath",
        ]),
        schema: {
          params: idParams,
          body: {
            type: "object",
            additionalProperties: false,
            required: ["itemKey", "kind"],
            properties: {
              itemKey: short(120),
              kind: { type: "string", enum: [...DELIVERY_ITEM_KINDS] },
              ownerRef: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }] },
              ownerRole: { anyOf: [{ type: "string", maxLength: 100 }, { type: "null" }] },
              versionHash: { anyOf: [{ type: "string", maxLength: 128 }, { type: "null" }] },
              dependsOn: { type: "array", items: short(120) },
              status: { type: "string", enum: [...DELIVERY_ITEM_STATUSES] },
              evidence: { type: "object" },
              draftPath: { anyOf: [{ type: "string", maxLength: 400 }, { type: "null" }] },
            },
          },
        },
      },
      async (request, reply) => {
        const item = await withTx(request, async (tx, scope) => {
          const exists = (
            await tx.query<{ id: string }>(
              `SELECT id FROM monitor_tasks
                WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4`,
              [scope.organizationId, scope.projectId, scope.userId, request.params.id],
            )
          ).rows[0];
          if (!exists) return null;
          return upsertDeliveryItem(tx, scope, { ...request.body, taskId: request.params.id });
        });
        if (!item) {
          return reply.code(404).send(errorBody("NOT_FOUND", "任务不存在或不可见。"));
        }
        return reply.code(201).send({ item });
      },
    );

    routes.post<{ Params: { id: string }; Body: Omit<ApplyReplyResolutionInput, "taskId"> }>(
      "/api/monitor/tasks/:id/delivery-items/reply",
      {
        preValidation: strictKeys([
          "questionKey",
          "authorRef",
          "resolvesQuestion",
          "decision",
          "evidenceQuote",
          "deadlineAt",
        ]),
        schema: {
          params: idParams,
          body: {
            type: "object",
            additionalProperties: false,
            required: ["questionKey", "authorRef", "resolvesQuestion"],
            properties: {
              questionKey: short(120),
              authorRef: short(200),
              resolvesQuestion: { type: "boolean" },
              decision: { anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }] },
              evidenceQuote: { anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }] },
              deadlineAt: { anyOf: [{ type: "string", maxLength: 64 }, { type: "number" }, { type: "null" }] },
            },
          },
        },
      },
      async (request) => {
        return withTx(request, (tx, scope) =>
          applyReplyResolution(tx, scope, { ...request.body, taskId: request.params.id }),
        );
      },
    );

    // ----- Single-Item Resource Sync Grants (OPT-13) -----

    routes.post<{ Body: CreateResourceSyncGrantInput }>("/api/monitor/item-sync/grants", {
      preValidation: strictKeys([
        "appSlug",
        "mcpServerName",
        "accountRef",
        "resourceType",
        "resourceId",
        "allowedTools",
        "allowedParams",
        "mode",
        "cadenceSeconds",
        "maxReads",
        "taskId",
        "taskRevision",
        "expiresAt",
        "baselineAt",
      ]),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["appSlug", "mcpServerName", "accountRef", "resourceType", "resourceId", "expiresAt"],
          properties: {
            appSlug: short(80),
            mcpServerName: short(160),
            accountRef: short(200),
            resourceType: { type: "string", enum: ["issue", "page", "thread", "local_copy"] },
            resourceId: short(240),
            allowedTools: { type: "array", items: short(120) },
            allowedParams: { type: "object" },
            mode: { type: "string", enum: ["once", "watch"] },
            cadenceSeconds: { anyOf: [{ type: "integer", minimum: 10 }, { type: "null" }] },
            maxReads: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] },
            taskId: { anyOf: [uuid, { type: "null" }] },
            taskRevision: { type: "integer", minimum: 1 },
            expiresAt: short(64),
            baselineAt: { anyOf: [short(64), { type: "null" }] },
          },
        },
      },
    }, async (request, reply) => {
      const result = await withTx(request, (tx, scope) => createResourceSyncGrant(tx, scope, request.body));
      return reply.code(result.ok ? 201 : 200).send(result);
    });

    routes.post<{ Params: { id: string }; Body: { reason?: string } }>(
      "/api/monitor/item-sync/grants/:id/revoke",
      {
        preValidation: strictKeys(["reason"]),
        schema: {
          params: idParams,
          body: {
            type: "object",
            additionalProperties: false,
            properties: {
              reason: short(200),
            },
          },
        },
      },
      async (request, reply) => {
        const result = await withTx(request, (tx, scope) =>
          revokeSyncGrant(tx, scope, request.params.id, request.body?.reason ?? "revoked"),
        );
        if (!result.grant) {
          return reply.code(404).send(errorBody("NOT_FOUND", "同步授权不存在或不可见。"));
        }
        return result;
      },
    );

    routes.get<{ Params: { id: string } }>("/api/monitor/item-sync/grants/:id/records", {
      schema: { params: idParams },
    }, async (request, reply) => {
      const result = await withTx(request, (tx, scope) => readActiveItemRecords(tx, scope, request.params.id));
      if (!result.grant) {
        return reply.code(404).send(errorBody("NOT_FOUND", "同步授权不存在或不可见。"));
      }
      return result;
    });

    // ----- Today Attention & Inbox Triage (OPT-14 / OPT-15) -----

    routes.get<{ Querystring: { now?: string } }>("/api/monitor/today-attention", {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { now: short(64) },
        },
      },
    }, async (request) => {
      return withTx(request, (tx, scope) => todayAttention(tx, scope, request.query.now ?? new Date()));
    });

    routes.get<{ Querystring: { limit?: number } }>("/api/monitor/inbox", {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { limit: { type: "integer", minimum: 1, maximum: 500 } },
        },
      },
    }, async (request) => {
      const items = await withTx(request, (tx, scope) => listPendingTriage(tx, scope, request.query.limit));
      return { items };
    });

    routes.get<{ Params:{id:string} }>("/api/monitor/inbox/:id",{schema:{params:idParams}},async (request,reply)=>{
      const item=await withTx(request,tx=>inboxOriginal(tx,request.params.id));
      return item ? {item} : reply.code(404).send(errorBody("NOT_FOUND","原文不存在或已停止访问。"));
    });
    routes.post<{ Params: { id: string }; Body: ReassignInboxItemInput }>("/api/monitor/inbox/:id/reassign", {
      preValidation: strictKeys(["status", "linkedTaskId", "linkedDecisionId", "reason"]),
      schema: {
        params: idParams,
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            status: { type: "string", enum: ["pending", "archived", "linked", "candidate"] },
            linkedTaskId: { anyOf: [uuid, { type: "null" }] },
            linkedDecisionId: { anyOf: [uuid, { type: "null" }] },
            reason: { anyOf: [{ type: "string", maxLength: 300 }, { type: "null" }] },
          },
        },
      },
    }, async (request, reply) => {
      const item = await withTx(request, (tx, scope) =>
        reassignInboxItem(tx, scope, request.params.id, request.body),
      );
      if (!item) {
        return reply.code(404).send(errorBody("NOT_FOUND", "收件箱条目不存在或不可见。"));
      }
      return { item };
    });

    // ----- Cascading Impact Graph (OPT-16) -----

    routes.get<{
      Querystring: { eventKey?: string; factKey?: string; targetKind?: ImpactTargetKind; status?: ImpactLinkStatus };
    }>("/api/monitor/impact-links", {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            eventKey: short(160),
            factKey: short(160),
            targetKind: { type: "string", enum: [...IMPACT_TARGET_KINDS] },
            status: { type: "string", enum: [...IMPACT_LINK_STATUSES] },
          },
        },
      },
    }, async (request) => {
      const items = await withTx(request, (tx, scope) => listImpactLinks(tx, scope, request.query));
      return { items };
    });

    routes.post<{Body:AttendancePlan}>("/api/monitor/impact-links/attendance",{
      schema:{body:{type:"object",additionalProperties:false,
        required:["eventKey","fileId","headcount","capacity","sequenceColumn","maintainCopy","prepareInquiry"],
        properties:{eventKey:short(160),fileId:uuid,headcount:{type:"integer",minimum:1,maximum:10000},
          capacity:{type:"integer",minimum:1},sequenceColumn:short(160),maintainCopy:{const:true},prepareInquiry:{const:true}}}}
    },async request=>withTx(request,tx=>bindAttendancePlan(tx,request.body)));

    routes.post<{ Body: PropagateFactChangeInput }>("/api/monitor/impact-links/propagate", {
      preValidation: strictKeys(["eventKey", "factKey", "newValue", "newVersion", "note"]),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["eventKey", "factKey", "newValue", "newVersion"],
          properties: {
            eventKey: short(160),
            factKey: short(160),
            newValue: {},
            newVersion: { type: "integer", minimum: 1 },
            note: { anyOf: [{ type: "string", maxLength: 400 }, { type: "null" }] },
          },
        },
      },
    }, async (request) => {
      return withTx(request, (tx, scope) => propagateFactChange(tx, scope, request.body));
    });

    // ----- Defect Records & Improvement Evaluation (OPT-17) -----

    routes.get<{
      Querystring: { category?: DefectCategory; status?: DefectStatus; scopeRef?: string };
    }>("/api/monitor/defects", {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            category: { type: "string", enum: ["system_omission", "user_workaround", "checker_regression"] },
            status: { type: "string", enum: ["open", "suggested", "adopted", "declined", "disabled", "fixed"] },
            scopeRef: { type: "string", maxLength: 200 },
          },
        },
      },
    }, async (request) => {
      const items = await withTx(request, (tx, scope) => listDefectRecords(tx, scope, request.query));
      return { items };
    });

    routes.post<{ Params: { id: string }; Body: { decision: "adopted" | "declined" | "disabled" } }>(
      "/api/monitor/defects/:id/respond",
      {
        preValidation: strictKeys(["decision"]),
        schema: {
          params: idParams,
          body: {
            type: "object",
            additionalProperties: false,
            required: ["decision"],
            properties: {
              decision: { type: "string", enum: ["adopted", "declined", "disabled"] },
            },
          },
        },
      },
      async (request, reply) => {
        const defect = await withTx(request, (tx, scope) =>
          respondToImprovementSuggestion(tx, scope, request.params.id, request.body.decision),
        );
        if (!defect) {
          return reply.code(404).send(errorBody("NOT_FOUND", "缺陷记录不存在或不可见。"));
        }
        return { defect };
      },
    );

    routes.post<{ Body: EvaluateCandidateInput }>("/api/monitor/improvements/evaluate", {
      preValidation: strictKeys(["candidateRef", "modelId", "budgetCap", "cases", "defectId"]),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["candidateRef", "modelId", "budgetCap", "cases"],
          properties: {
            candidateRef: short(200),
            modelId: short(120),
            budgetCap: { type: "integer", minimum: 0 },
            cases: { type: "array" },
            defectId: uuid,
          },
        },
      },
    }, async (request) => {
      return withTx(request, (tx, scope) => evaluateCandidateImprovement(tx, scope, request.body));
    });
  });
}
