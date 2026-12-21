import { isDeepStrictEqual } from "node:util";
import { validateConnectorParameters, validateInputContract } from "./connector-parameters.ts";
import { HEAD_INTERVAL, HEAD_OBJECT, headChecks, headTarget, branchLabel } from "./github-head.ts";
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
function releaseStories(request?:Record<string,unknown>) {
  return request?.objectType==="用户故事" && record(request.scope).description===releaseScope;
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
    && (request.objectType !== HEAD_OBJECT || (capability.createdBy === request.createdBy
      && headTarget(request.objectType, requestScope) && capability.sourceRef === "plugin://" + requestScope.plugin
      && capability.credentialRef === "plugin:" + requestScope.plugin))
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

// The receipt reports the outcome of this check. Keep connector diagnostics
// and field names on the problem record, out of the conversation.
export function capabilityBlockerText(blocker: CapabilityReadiness["blocker"], request?:Record<string,unknown>) {
  const repo = headTarget(request?.objectType, record(request?.scope));
  if (repo) return {
    receipt: "监控尚未启用。请先确认仓库的只读接入。",
    reason: `还没有可读取 ${repo} ${branchLabel(record(request?.scope).branch)}最新提交的 GitHub 数据源。`,
    recommendation: "请确认只读接入并完成试读，再审核采集方式和提醒规则。",
  };
  if (releaseStories(request) && (blocker === "MISSING_FIELDS" || blocker === "MISSING_SOURCE")) {
    return {
      receipt: blocker === "MISSING_SOURCE" ? "监控尚未启用。请接入包含关联用户故事和完成状态的发版清单，再复检。"
        : "监控尚未启用。现有来源无法完整提供发版、用户故事和完成状态，请补齐后复检。",
      reason: blocker === "MISSING_SOURCE" ? "没有可用的数据源核对发版记录、关联的用户故事及完成状态。" : "现有来源无法完整提供发版编号、关联用户故事编号和完成状态。",
      recommendation: "请接入每次发版的完整故事清单，逐条提供 releaseId、storyId 和布尔值 completed，再复检。",
    };
  }
  if (blocker === "CONNECTOR_PARAMETERS_REQUIRED") {
    return {
      receipt: "监控尚未启用。请补齐数据源的连接设置，再复检。",
      reason: "已登记的数据源连接器参数合同无效或含有未提供的必填参数，不能按默认值判定可用。",
      recommendation: "请补齐并校验连接器参数合同，再按原范围复检。",
    };
  }
  if (blocker === "ADAPTER_UNAVAILABLE") {
    return {
      receipt: "监控尚未启用。当前无法读取这个数据源，请检查接入方式后复检。",
      reason: "已登记的数据源当前没有可用的读取适配器；本机只支持 fixture:// 合成来源、local-file:// 本机文件和 local-git:// 本机仓库。",
      recommendation: "配置并验证该连接器的读取适配器和受限参数，再按原范围复检。",
    };
  }
  return {
    receipt: "暂时读不到所需的记录，监控还没开始。",
    reason: "能力目录中没有与需求对象和范围匹配的已启用数据源。",
    recommendation: "请登记并验证最小范围的数据源或样本能力，再按原范围复检。",
  };
}

// Chat registration and the background trial use the same project-scoped checks.
// This prepares drafts only. Review and activation are separate operations.
export async function prepareRequest(tx:StoreTransaction, requestId:string, botDraftEnabled=false) {
    const request = await getMonitorRequest(tx, requestId);
    if (!request) return { status: "FAILED" as const, reason: "需求记录不存在。" };
    if (request.status==="CLOSED") return {status:"FAILED" as const, reason:"这项监控已删除。"};
    const repository = headTarget(request.objectType, record(request.scope));
    const branch = repository ? record(request.scope).branch as string|undefined : undefined;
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
        title: repository ? `GitHub · ${repository} ${branchLabel(branch)}提交监控` : `缺少 ${String(request.objectType)} 数据能力`,
        reason: blockerText.reason,
        impact: "无法验证需求中的监控目标；不能把缺少数据解释为没有风险。",
        recommendation: blockerText.recommendation,
        relatedRequestIds: requestIds,
        evidence: [{ kind: "capability_lookup", objectType: request.objectType, scope: request.scope,
          blocker: readiness.blocker,
          matchingCapabilityTypes: [...new Set(readiness.matching.map((capability) => String(capability.sourceType ?? "UNKNOWN")))].slice(0, 10),
          supportedSourceRefSchemes: ["fixture://", "local-file://", "local-git://", "plugin://"] }],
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
        reason: "数据源已匹配，请在监控列表核对草稿并审核启用。", impact: "", recommendation: "",
        relatedRequestIds: requestIds, evidence: Array.isArray(existingGap.evidence) ? existingGap.evidence : [], status: "RESOLVED",
      });
    }

    const ruleName = repository ? `GitHub · ${repository} 提交变化` : `自动草稿 · ${String(request.title).slice(0, 140)}`;
    const origin = repository ? "github-head" : "local_synthetic_trial";
    const cadenceSeconds = repository ? HEAD_INTERVAL : 60;
    const ruleDefinition = {
      origin,
      requestIds,
      objectType: request.objectType,
      capabilityId: available.id,
      ...(releaseStories(request) ? {scenario:"release-stories"} : {}),
      // Snapshot storage emits the baseline and actual changes only. Missing
      // transition evidence is UNKNOWN and can never establish a clean baseline.
      checks: repository ? headChecks(repository,branch) : releaseStories(request) ? [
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
    if (!botDraftEnabled || repository) {
      rule = (await listRules(tx, { summary: `request-group:${groupId}` }))[0];
      if (!rule) {
        newRule = true;
        rule = await createRuleWithVersion(tx, {
          name: ruleName,
          summary: `request-group:${groupId}`,
          content: {
            version: 1,
            ...(repository ? { severity: "INFO" } : { severity: "HIGH", skillRef: "fixture://release-risk-review" }),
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
            content: { version: currentVersion + 1, ...(repository ? { severity: "INFO" } : { severity: "HIGH", skillRef: "fixture://release-risk-review" }), definition: ruleDefinition, notificationPolicy: rulePolicy },
          });
          if (!next) throw new Error("RULE_VERSION_CONFLICT");
          rule = { ...rule, currentVersion: currentVersion + 1, versions: [...versions, next] };
        }
      }
    }

    const collectorName = repository ? `GitHub · ${repository} ${branchLabel(branch)} · ${groupId.slice(0, 12)}` : `自动采集器 · ${groupId.slice(0, 12)}`;
    // Omit an absent time window. An explicit {} is an invalid bounded
    // window and would make activation reject an otherwise valid draft.
    const definition = { origin, requestIds, objectType: request.objectType, capabilityId: available.id,
      ...(Object.keys(record(request.timeWindow)).length ? { timeWindow: request.timeWindow } : {}), sampleEvents: [] };
    let collector = (await listCollectors(tx, { name: collectorName }))[0];
    const newCollector = !collector;
    if (!collector) {
      collector = await createCollectorWithVersion(tx, {
        name: collectorName,
        sourceType: "DATA_SOURCE",
        content: {
          version: 1,
          cadenceSeconds,
          definition,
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
            cadenceSeconds,
            definition,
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
