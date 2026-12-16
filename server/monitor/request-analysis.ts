import { isDeepStrictEqual } from "node:util";
import { validateConnectorParameters, validateInputContract } from "./connector-parameters.ts";
import { hasReadAdapter } from "./source-profile.ts";
import type { StoreTransaction } from "./store/types.ts";
import {
  appendAudit, createCollectorWithVersion, createCollectorVersion, createRuleWithVersion,
  createRuleVersion, getMonitorRequest, listCapabilities, listCollectors, listGaps,
  listMonitorRequests, listRules, updateMonitorRequestStatus, upsertGap,
} from "./store/repositories.ts";

function record(value:unknown): Record<string,unknown> {
  return value && typeof value==="object" && !Array.isArray(value) ? value as Record<string,unknown> : {};
}
export const releaseScope = "当前项目每次发版关联的用户故事";
export function releaseStoryIntent(text:string) {
  return /发版|版本发布|发布版本/.test(text) && /用户故事/.test(text) && /完成/.test(text);
}
function releaseStories(request?:Record<string,unknown>) {
  return request?.objectType==="用户故事" && releaseStoryIntent(String(request.description));
}

function requestGroupKey(row: Record<string, unknown>): string | null {
  return typeof row.groupKey === "string" ? row.groupKey : null;
}

interface CapabilityReadiness {
  capability: Record<string, unknown> | null;
  blocker: "MISSING_FIELDS" | "MISSING_SOURCE" | "ADAPTER_UNAVAILABLE" | "CONNECTOR_PARAMETERS_REQUIRED" | null;
  matching: Record<string, unknown>[];
}

export function matchingRequestCapabilities(
  capabilities: Record<string, unknown>[],
  request: Record<string, unknown> | undefined,
): Record<string, unknown>[] {
  if (!request || typeof request.objectType !== "string" || !request.objectType.trim()) return [];
  const requestScope = record(request.scope);
  if (!Object.keys(requestScope).length) return [];
  return capabilities.filter((capability) => capability.status === "ACTIVE"
    && capability.objectType === request.objectType
    && Object.keys(record(capability.scope)).length > 0
    && isDeepStrictEqual(record(capability.scope), requestScope));
}

export function assessCapabilityReadiness(matching: Record<string, unknown>[], request?:Record<string,unknown>): CapabilityReadiness {
  const fixtureSources = matching.filter((capability) => capability.sourceType === "DATA_SOURCE"
    && hasReadAdapter(capability.sourceRef));
  let missingFields=false;
  for (const capability of fixtureSources) {
    const inputContract = capability.inputContract ?? {};
    if (validateInputContract(inputContract).ok && validateConnectorParameters(inputContract, {}).ok) {
      if (releaseStories(request)) {
        const output = record(capability.outputContract);
        const fields = record(output.properties);
        if (!validateInputContract(output).ok || output.type !== "object" ||
          record(fields.releaseId).type !== "string" || record(fields.storyId).type !== "string" ||
          record(fields.completed).type !== "boolean") {
          missingFields=true;
          continue;
        }
      }
      return { capability, blocker: null, matching };
    }
  }
  const blocker = missingFields ? "MISSING_FIELDS" : fixtureSources.length > 0 ? "CONNECTOR_PARAMETERS_REQUIRED"
    : matching.some((capability) => capability.sourceType === "DATA_SOURCE" || capability.sourceType === "API")
      ? "ADAPTER_UNAVAILABLE" : "MISSING_SOURCE";
  return { capability: null, blocker, matching };
}

export function capabilityBlockerText(blocker: CapabilityReadiness["blocker"], request?:Record<string,unknown>): { reason: string; recommendation: string } {
  if (releaseStories(request) && (blocker === "MISSING_FIELDS" || blocker === "MISSING_SOURCE")) {
    return {
      reason: blocker === "MISSING_SOURCE" ? "没有可用的数据源核对发版记录、关联的用户故事及完成状态。" : "现有来源无法完整提供发版编号、关联用户故事编号和完成状态。",
      recommendation: "请接入每次发版的完整故事清单，逐条提供 releaseId、storyId 和布尔值 completed，再复检。",
    };
  }
  if (blocker === "CONNECTOR_PARAMETERS_REQUIRED") {
    return {
      reason: "已登记的数据源连接器参数合同无效或含有未提供的必填参数，不能按默认值判定可用。",
      recommendation: "请补齐并校验连接器参数合同，再按原范围复检。",
    };
  }
  if (blocker === "ADAPTER_UNAVAILABLE") {
    return {
      reason: "已登记的数据源当前没有可用的读取适配器；本机只支持 fixture:// 合成来源、local-file:// 本机文件和 local-git:// 本机仓库。",
      recommendation: "配置并验证该连接器的读取适配器和受限参数，再按原范围复检。",
    };
  }
  return {
    reason: "能力目录中没有与需求对象和范围匹配的已启用数据源。",
    recommendation: "请登记并验证最小范围的数据源或样本能力，再按原范围复检。",
  };
}

// Chat registration and the background trial use the same project-scoped checks.
// This prepares drafts only. Review and activation are separate operations.
export async function prepareRequest(tx:StoreTransaction, requestId:string, botDraftEnabled=false) {
    const request = await getMonitorRequest(tx, requestId);
    if (!request) return { status: "FAILED" as const, reason: "需求记录不存在。" };
    const groupKey = requestGroupKey(request);
    if (groupKey) await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["request:"+groupKey]);
    const related = groupKey
      ? await listMonitorRequests(tx, { groupKey })
      : [request];
    const requestIds = related.map((item) => String(item.id));
    const capabilities = await listCapabilities(tx, {
      objectType: String(request.objectType ?? ""),
      status: "ACTIVE",
      scope: record(request.scope),
    });
    const readiness = assessCapabilityReadiness(matchingRequestCapabilities(capabilities, request), request);
    const available = readiness.capability;
    const groupId = groupKey ?? String(request.id);
    const gapKey = `request-capability:${groupId}`;
    const gaps: string[] = [];
    if (!available) {
      const blockerText = capabilityBlockerText(readiness.blocker,request);
      const gap = await upsertGap(tx, {
        gapKey,
        kind: readiness.blocker === "MISSING_FIELDS" ? "FIELD" : "DATA",
        title: `缺少 ${String(request.objectType)} 数据能力`,
        reason: blockerText.reason,
        impact: "无法验证需求中的监控目标；不能把缺少数据解释为没有风险。",
        recommendation: blockerText.recommendation,
        relatedRequestIds: requestIds,
        evidence: [{ kind: "capability_lookup", objectType: request.objectType, scope: request.scope,
          blocker: readiness.blocker,
          matchingCapabilityTypes: [...new Set(readiness.matching.map((capability) => String(capability.sourceType ?? "UNKNOWN")))].slice(0, 10),
          supportedSourceRefSchemes: ["fixture://", "local-file://", "local-git://"] }],
      });
      gaps.push(String(gap.id));
      const finalStatus = "NEEDS_CLARIFICATION";
      for (const item of related) {
        const current = Number(item.version ?? request.version);
        if (item.status !== finalStatus) {
          if (!await updateMonitorRequestStatus(tx, { id: String(item.id), status: finalStatus, expectedVersion: current })) throw new Error("REQUEST_VERSION_CONFLICT");
        }
      }
      await appendAudit(tx, { action: "request.trial.complete", objectType: "request", objectId: requestId, outcome: "SUCCEEDED", details: { status: "GAPS", capabilityId: null, gapIds: gaps, draftsCreated: false } });
      return {
        status: "GAPS" as const, ...blockerText,
        capabilityId: null,
        gapIds: gaps,
        draftStatus: "NOT_CREATED",
        collectorDraftStatus: "NOT_CREATED",
      };
    }

    const existingGap = (await listGaps(tx, { gapKey }))[0];
    if (existingGap && existingGap.status !== "RESOLVED") {
      await upsertGap(tx, {
        id: String(existingGap.id), gapKey, kind: String(existingGap.kind), title: String(existingGap.title),
        reason: String(existingGap.reason), impact: String(existingGap.impact ?? ""), recommendation: String(existingGap.recommendation ?? ""),
        relatedRequestIds: requestIds, evidence: Array.isArray(existingGap.evidence) ? existingGap.evidence : [], status: "RESOLVED",
      });
    }

    const ruleName = `自动草稿 · ${String(request.title).slice(0, 140)}`;
    const ruleDefinition = {
      origin: "local_synthetic_trial",
      requestIds,
      objectType: request.objectType,
      capabilityId: available.id,
      ...(releaseStories(request) ? {scenario:"release-stories"} : {}),
      checks: releaseStories(request) ? [
        { id: "story-incomplete", field: "completed", operator: "equals", value: false, outcome: "RISK", reason: "发版时用户故事尚未完成。" },
        { id: "story-complete", field: "completed", operator: "equals", value: true, outcome: "PASS", reason: "用户故事已完成。" },
      ] : [
        { id: "risk-flag-true", field: "riskFlag", operator: "equals", value: true, outcome: "RISK", reason: "来源证据将该对象标记为需要关注。" },
        { id: "risk-flag-false", field: "riskFlag", operator: "equals", value: false, outcome: "PASS", reason: "来源证据明确标记为无风险。" },
      ],
    };
    const rulePolicy = { channel: "in-app", mode: "manual-review" };
    let rule: Record<string, unknown> | undefined;
    let newRule = false;
    if (!botDraftEnabled) {
      rule = (await listRules(tx, { summary: `request-group:${groupId}` }))[0];
      if (!rule) {
        newRule = true;
        rule = await createRuleWithVersion(tx, {
          name: ruleName,
          summary: `request-group:${groupId}`,
          content: {
            version: 1,
            severity: "HIGH",
            skillRef: "fixture://release-risk-review",
            definition: ruleDefinition,
            notificationPolicy: rulePolicy,
          },
        });
      } else if (available) {
        const versions = Array.isArray(rule.versions) ? rule.versions as Array<Record<string, unknown>> : [];
        const currentVersion = Number(rule.currentVersion ?? 1);
        const currentDefinition = record(versions.find((version) => Number(version.version) === currentVersion)?.definition);
        if (currentDefinition.capabilityId !== available.id) {
          const next = await createRuleVersion(tx, {
            ruleId: String(rule.id), expectedCurrentVersion: currentVersion,
            content: { version: currentVersion + 1, severity: "HIGH", skillRef: "fixture://release-risk-review", definition: ruleDefinition, notificationPolicy: rulePolicy },
          });
          if (!next) throw new Error("RULE_VERSION_CONFLICT");
          rule = { ...rule, currentVersion: currentVersion + 1, versions: [...versions, next] };
        }
      }
    }

    const collectorName = `自动采集器 · ${groupId.slice(0, 12)}`;
    let collector = (await listCollectors(tx, { name: collectorName }))[0];
    const newCollector = !collector;
    if (!collector) {
      collector = await createCollectorWithVersion(tx, {
        name: collectorName,
        sourceType: "DATA_SOURCE",
        content: {
          version: 1,
          cadenceSeconds: 60,
          definition: {
            origin: "local_synthetic_trial",
            requestIds,
            objectType: request.objectType,
            ...(available ? { capabilityId: available.id } : {}),
            timeWindow: request.timeWindow,
            sampleEvents: [],
          },
        },
      });
    } else if (available) {
      const versions = Array.isArray(collector.versions) ? collector.versions as Array<Record<string, unknown>> : [];
      const currentVersion = Number(collector.currentVersion ?? 1);
      const currentDefinition = record(versions.find((version) => Number(version.version) === currentVersion)?.definition);
      if (currentDefinition.capabilityId !== available.id) {
        const next = await createCollectorVersion(tx, {
          collectorId: String(collector.id), expectedCurrentVersion: currentVersion,
          content: {
            version: currentVersion + 1,
            cadenceSeconds: 60,
            definition: { origin: "local_synthetic_trial", requestIds, objectType: request.objectType, capabilityId: available.id, timeWindow: request.timeWindow, sampleEvents: [] },
          },
        });
        if (!next) throw new Error("COLLECTOR_VERSION_CONFLICT");
        collector = { ...collector, currentVersion: currentVersion + 1, versions: [...versions, next] };
      }
    }

    const finalStatus = "READY";
    for (const item of related.length ? related : [request]) {
      const current = Number(item.version ?? request.version);
      if (item.status !== finalStatus) {
        if (!await updateMonitorRequestStatus(tx, { id: String(item.id), status: finalStatus, expectedVersion: current })) throw new Error("REQUEST_VERSION_CONFLICT");
      }
    }
    return { status:"READY" as const, request, available, collector, collectorName, rule, newRule, newCollector, gapIds:gaps };
}
