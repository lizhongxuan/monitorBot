import { createHash } from "node:crypto";

const base = new URL(process.env.MONITOR_BASE_URL ?? "http://127.0.0.1:4170");
if (base.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) {
  throw new Error("End-to-end smoke test only supports a local loopback HTTP server.");
}
const operationTimeoutMs = Number(process.env.MONITOR_E2E_OPERATION_TIMEOUT_MS ?? "10000");
if (!Number.isInteger(operationTimeoutMs) || operationTimeoutMs < 1_000 || operationTimeoutMs > 300_000) {
  throw new Error("MONITOR_E2E_OPERATION_TIMEOUT_MS must be an integer from 1000 to 300000");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function login(identityId) {
  const response = await fetch(new URL("/api/monitor/fixture-login", base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityId }),
  });
  const body = await response.json();
  const cookie = response.headers.getSetCookie?.()[0]?.split(";")[0];
  assert(response.ok && body.csrfToken && cookie, `Fixture login failed (${response.status}).`);
  return { cookie, csrfToken: body.csrfToken };
}

async function call(auth, method, path, body) {
  const response = await fetch(new URL(path, base), {
    method,
    headers: {
      ...(auth ? { cookie: auth.cookie } : {}),
      ...(auth && !["GET", "HEAD", "OPTIONS"].includes(method) ? { "x-csrf-token": auth.csrfToken } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = response.status === 204 ? null : await response.json();
  return { status: response.status, data };
}

async function waitForOperation(auth, operationId) {
  const deadline = Date.now() + operationTimeoutMs;
  let lastStatus = "not_checked";
  while (Date.now() < deadline) {
    const result = await call(auth, "GET", `/api/monitor/operations/${operationId}`);
    assert(result.status === 200, `Operation lookup failed (${result.status}).`);
    lastStatus = result.data.status;
    if (["DONE", "FAILED", "SUBMIT_UNKNOWN"].includes(lastStatus)) return result.data;
    await new Promise((resolve) => setTimeout(resolve, Math.min(200, Math.max(1, deadline - Date.now()))));
  }
  throw new Error(`Worker did not finish the operation within ${operationTimeoutMs} ms (last status: ${lastStatus}).`);
}

const options = await (await fetch(new URL("/api/monitor/auth/options", base))).json();
assert(options.fixtureLoginEnabled, "Local fixture authentication is not enabled; refusing to continue.");
const admin = await login("fixture-admin");
const runId = crypto.randomUUID();
const objectType = `release_${runId.slice(0, 8)}`;
const businessDomain = `release-monitoring-${runId}`;
const desiredLatency = "5 minutes";
const desiredRisk = `riskFlag=true · ${runId}`;
const groupKeyInput = {
  businessDomain,
  objectType,
  scope: "fixture project",
  timeWindow: { from: "2026-12-01", to: "2026-12-31" },
  desiredRisk,
  desiredLatency,
};
const stable = (value) => Array.isArray(value) ? `[${value.map(stable).join(",")}]`
  : value && typeof value === "object"
    ? `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`).join(",")}}`
    : JSON.stringify(value) ?? "null";
const groupKey = createHash("sha256").update(stable(groupKeyInput)).digest("hex");
const requestBody = {
  requestId: `e2e-request-${runId}`,
  title: "隔离闭环验收",
  description: "仅使用合成数据验证需求、审批、风险事件与证据通知链路。",
  businessDomain,
  objectType,
  scope: "fixture project",
  timeWindow: { from: "2026-12-01", to: "2026-12-31" },
  desiredRisk,
  desiredLatency,
};
const created = await call(admin, "POST", "/api/monitor/requests", requestBody);
assert(created.status === 201, `Request create failed (${created.status}).`);
const replay = await call(admin, "POST", "/api/monitor/requests", requestBody);
assert(replay.status === 201 && replay.data.id === created.data.id, "Same requestId was not replayed.");
const conflict = await call(admin, "POST", "/api/monitor/requests", { ...requestBody, title: "Changed payload" });
assert(conflict.status === 409, "Changed payload reused an idempotency key.");
const secondRequest = await call(admin, "POST", "/api/monitor/requests", {
  ...requestBody,
  requestId: `e2e-second-request-${runId}`,
  title: "同范围的第二条监控需求",
  description: "单独留存的第二条原始需求，与第一条共享试跑范围。",
});
assert(secondRequest.status === 201 && secondRequest.data.id !== created.data.id, "Second source request was not retained separately.");

const rulesBeforeBlockedTrial = await call(admin, "GET", "/api/monitor/rules");
const collectorsBeforeBlockedTrial = await call(admin, "GET", "/api/monitor/collectors");
assert(rulesBeforeBlockedTrial.status === 200 && collectorsBeforeBlockedTrial.status === 200,
  "Could not establish the configuration baseline before a blocked trial.");
const trial = await call(admin, "POST", `/api/monitor/requests/${created.data.id}/trials`, { requestId: `e2e-trial-${runId}` });
assert(trial.status === 202, `Trial submit failed (${trial.status}).`);
const missingCapabilityTrial = await waitForOperation(admin, trial.data.operationId);
assert(missingCapabilityTrial.status === "DONE" && missingCapabilityTrial.result?.status === "GAPS", "Missing capability did not produce a gap result.");
assert(missingCapabilityTrial.result?.draftStatus === "NOT_CREATED"
  && missingCapabilityTrial.result?.collectorDraftStatus === "NOT_CREATED"
  && !missingCapabilityTrial.result?.ruleId && !missingCapabilityTrial.result?.collectorId,
  "A trial without a usable capability returned or created unbound configuration drafts.");
const rulesAfterBlockedTrial = await call(admin, "GET", "/api/monitor/rules");
const collectorsAfterBlockedTrial = await call(admin, "GET", "/api/monitor/collectors");
assert(rulesAfterBlockedTrial.status === 200 && collectorsAfterBlockedTrial.status === 200
  && rulesAfterBlockedTrial.data.items.length === rulesBeforeBlockedTrial.data.items.length
  && collectorsAfterBlockedTrial.data.items.length === collectorsBeforeBlockedTrial.data.items.length,
  "A trial without a usable capability changed the rule or collector catalog.");
const clarificationBody = {
  requestId: `e2e-clarification-${runId}`,
  answer: "只监控当前项目，并在缺少候选版本关联时保留为待确认。",
};
const clarification = await call(admin, "POST", `/api/monitor/requests/${created.data.id}/clarifications`, clarificationBody);
assert(clarification.status === 202, `Clarification submit failed (${clarification.status}).`);
const clarificationReplay = await call(admin, "POST", `/api/monitor/requests/${created.data.id}/clarifications`, clarificationBody);
assert(clarificationReplay.status === 202
  && clarificationReplay.data.clarificationId === clarification.data.clarificationId
  && clarificationReplay.data.operationId === clarification.data.operationId,
  "Clarification replay did not return the original recheck.");
const clarificationTrial = await waitForOperation(admin, clarification.data.operationId);
assert(clarificationTrial.status === "DONE" && clarificationTrial.result?.status === "GAPS",
  "Clarification did not preserve the open gap when its data was still missing.");
const clarifiedRequest = await call(admin, "GET", `/api/monitor/requests/${created.data.id}`);
assert(clarifiedRequest.status === 200
  && clarifiedRequest.data.request.clarifications.length === 1
  && clarifiedRequest.data.request.clarifications[0].answer === clarificationBody.answer
  && clarifiedRequest.data.request.description.includes(clarificationBody.answer),
  "Clarification history or its request context was not persisted.");
const conversationMessages = clarifiedRequest.data.messages;
assert(Array.isArray(conversationMessages)
  && conversationMessages.some((message) => message.role === "USER" && message.content === requestBody.description)
  && conversationMessages.some((message) => message.id === clarification.data.clarificationId
    && message.role === "USER" && message.content === clarificationBody.answer
    && message.operationId === clarification.data.operationId)
  && conversationMessages.some((message) => message.role === "SYSTEM"
    && message.operationId === clarification.data.operationId && message.metadata.operationStatus === "DONE")
  && conversationMessages.some((message) => message.role === "ASSISTANT"
    && message.operationId === clarification.data.operationId && message.content.includes("能力或数据缺口")),
  "Persistent request conversation did not link the original request, clarification, trial state, and result.");
const gapList = (await call(admin, "GET", "/api/monitor/gaps")).data.items;
let gap = gapList.find((item) => item.requestIds.includes(created.data.id) && item.requestIds.includes(secondRequest.data.id));
assert(gap?.status === "OPEN", "One shared open gap was not linked to both raw requests.");

const groupedRequestVariants = [
  { businessDomain: `domain-a-${runId}`, desiredLatency: "5 minutes" },
  { businessDomain: `domain-b-${runId}`, desiredLatency: "5 minutes" },
  { businessDomain: `domain-a-${runId}`, desiredLatency: "1 minute" },
];
const groupedRequestIds = [];
for (const [index, variant] of groupedRequestVariants.entries()) {
  const groupedRequest = await call(admin, "POST", "/api/monitor/requests", {
    ...requestBody,
    requestId: `e2e-group-variant-${index}-${runId}`,
    title: `需求合并口径样例 ${index + 1}`,
    businessDomain: variant.businessDomain,
    desiredLatency: variant.desiredLatency,
  });
  assert(groupedRequest.status === 201, "A request with a grouping variant was rejected.");
  groupedRequestIds.push(groupedRequest.data.id);
  const groupedTrial = await call(admin, "POST", `/api/monitor/requests/${groupedRequest.data.id}/trials`, {
    requestId: `e2e-group-variant-trial-${index}-${runId}`,
  });
  assert(groupedTrial.status === 202, "A grouping-variant trial was not accepted.");
  const groupedResult = await waitForOperation(admin, groupedTrial.data.operationId);
  assert(groupedResult.status === "DONE" && groupedResult.result?.status === "GAPS",
    "A missing capability did not retain the request-group gap.");
}
const groupedGaps = (await call(admin, "GET", "/api/monitor/gaps")).data.items
  .filter((item) => groupedRequestIds.some((id) => item.requestIds.includes(id)));
assert(groupedGaps.length === 3
  && groupedRequestIds.every((id) => groupedGaps.filter((item) => item.requestIds.includes(id)).length === 1)
  && new Set(groupedGaps.map((item) => item.id)).size === 3,
"Requests with different business domains or latency expectations were merged into one gap.");

const invalidInputContract = await call(admin, "POST", "/api/monitor/capabilities", {
  requestId: `e2e-invalid-input-contract-${runId}`,
  name: `无效输入合同 ${runId.slice(0, 8)}`,
  objectType,
  scope: "fixture project",
  sourceType: "sample",
  inputContract: { type: "object", properties: { query: { type: "string", pattern: ".*" } } },
});
assert(invalidInputContract.status === 422, "An unsupported connector inputContract keyword was accepted.");

const toolCapability = await call(admin, "POST", "/api/monitor/capabilities", {
  requestId: `e2e-tool-capability-${runId}`,
  name: `合成工具能力 ${runId.slice(0, 8)}`,
  domain: "release verification",
  objectType,
  scope: "fixture project",
  sourceType: "TOOL",
  sourceRef: "fixture://not-a-data-source",
});
assert(toolCapability.status === 201, "Synthetic tool capability could not be registered.");
const toolRecheck = await call(admin, "POST", `/api/monitor/gaps/${gap.id}/rechecks`, {
  requestId: `e2e-tool-recheck-${runId}`, expectedVersion: gap.version,
});
assert(toolRecheck.status === 202, `Tool capability recheck submit failed (${toolRecheck.status}).`);
const toolRecheckResult = await waitForOperation(admin, toolRecheck.data.operationId);
assert(toolRecheckResult.status === "DONE" && toolRecheckResult.result?.status === "OPEN"
  && toolRecheckResult.result?.available === false,
  "A tool capability was incorrectly treated as a data source.");
gap = (await call(admin, "GET", "/api/monitor/gaps")).data.items.find((item) => item.id === gap.id);

const unsupportedCapability = await call(admin, "POST", "/api/monitor/capabilities", {
  requestId: `e2e-unsupported-capability-${runId}`,
  name: `未实现读取适配器 ${runId.slice(0, 8)}`,
  domain: "release verification",
  objectType,
  scope: "fixture project",
  sourceType: "DATA_SOURCE",
  sourceRef: "https://source.invalid/releases",
});
assert(unsupportedCapability.status === 201, "Unsupported source fixture could not be registered.");
const unsupportedCollector = await call(admin, "POST", "/api/monitor/collectors", {
  requestId: `e2e-unsupported-collector-${runId}`,
  name: `未实现来源采集器 ${runId.slice(0, 8)}`,
  definition: { capabilityId: unsupportedCapability.data.id, objectType, sampleEvents: [] },
});
assert(unsupportedCollector.status === 201, "Registered source collector draft was not retained.");
const unsupportedCollectorReview = await call(admin, "POST",
  `/api/monitor/collectors/${unsupportedCollector.data.id}/versions/1/reviews`, {
    requestId: `e2e-unsupported-collector-review-${runId}`, expectedVersion: 1, decision: "approve",
  });
assert(unsupportedCollectorReview.status === 200, "Unsupported source collector draft could not be reviewed.");
const unsupportedCollectorActivation = await call(admin, "POST",
  `/api/monitor/collectors/${unsupportedCollector.data.id}/actions`, {
    requestId: `e2e-unsupported-collector-activate-${runId}`, expectedVersion: 1, action: "activate",
  });
assert(unsupportedCollectorActivation.status === 409
  && unsupportedCollectorActivation.data.error?.code === "SOURCE_ADAPTER_UNAVAILABLE",
  "A collector without a registered read adapter was activated.");
const unsupportedRecheck = await call(admin, "POST", `/api/monitor/gaps/${gap.id}/rechecks`, {
  requestId: `e2e-unsupported-source-recheck-${runId}`, expectedVersion: gap.version,
});
assert(unsupportedRecheck.status === 202, `Unsupported source recheck submit failed (${unsupportedRecheck.status}).`);
const unsupportedRecheckResult = await waitForOperation(admin, unsupportedRecheck.data.operationId);
assert(unsupportedRecheckResult.status === "DONE" && unsupportedRecheckResult.result?.status === "OPEN"
  && unsupportedRecheckResult.result?.available === false,
  "An unimplemented source was reported as ready.");
const stillOpenGap = (await call(admin, "GET", "/api/monitor/gaps")).data.items.find((item) => item.id === gap.id);
assert(stillOpenGap?.status === "OPEN" && stillOpenGap.reason.includes("读取适配器"),
  "The unsupported source did not leave an actionable open gap.");
gap = stillOpenGap;

const capability = await call(admin, "POST", "/api/monitor/capabilities", {
  requestId: `e2e-capability-${runId}`,
  name: `合成数据源 ${runId.slice(0, 8)}`,
  domain: "release verification",
  objectType,
  tags: ["synthetic", "e2e"],
  scope: "fixture project",
  freshnessSeconds: 60,
  sourceType: "sample",
  sourceRef: "fixture://e2e-release-events",
  outputContract: {
    type: "object",
    properties: {
      riskFlag: { type: "boolean" },
      summary: { type: "string" },
    },
  },
});
assert(capability.status === 201, `Synthetic capability creation failed (${capability.status}).`);
const recheck = await call(admin, "POST", `/api/monitor/gaps/${gap.id}/rechecks`, {
  requestId: `e2e-gap-recheck-${runId}`, expectedVersion: gap.version,
});
assert(recheck.status === 202, `Gap recheck submit failed (${recheck.status}).`);
const recheckResult = await waitForOperation(admin, recheck.data.operationId);
assert(recheckResult.status === "DONE" && recheckResult.result?.status === "RESOLVED", "Gap did not resolve after adding the matching capability.");
const refreshedRequest = await call(admin, "GET", `/api/monitor/requests/${secondRequest.data.id}`);
assert(refreshedRequest.status === 200 && refreshedRequest.data.request.status === "READY", "The related request was not re-evaluated after recheck.");

const resolvedTrial = await call(admin, "POST", `/api/monitor/requests/${created.data.id}/trials`, { requestId: `e2e-resolved-trial-${runId}` });
assert(resolvedTrial.status === 202, `Resolved trial submit failed (${resolvedTrial.status}).`);
const trialResult = await waitForOperation(admin, resolvedTrial.data.operationId);
assert(trialResult.status === "DONE" && trialResult.result?.status === "READY", "Resolved trial did not produce a ready result.");

const structuredScopeObjectType = `structured_scope_${runId.slice(0, 8)}`;
const structuredScope = { description: "fixture project", department: "engineering" };
const structuredScopeRequest = await call(admin, "POST", "/api/monitor/requests", {
  requestId: `e2e-structured-scope-request-${runId}`,
  title: "Structured scope exact-match check",
  description: "A matching description with a different department must not close the gap.",
  objectType: structuredScopeObjectType,
  scope: structuredScope,
  timeWindow: { from: "2026-12-01", to: "2026-12-31" },
});
assert(structuredScopeRequest.status === 201, "Structured-scope request was rejected.");
const structuredScopeTrial = await call(admin, "POST",
  `/api/monitor/requests/${structuredScopeRequest.data.id}/trials`, {
    requestId: `e2e-structured-scope-trial-${runId}`,
  });
assert(structuredScopeTrial.status === 202, "Structured-scope trial was not accepted.");
await waitForOperation(admin, structuredScopeTrial.data.operationId);
let structuredScopeGap = (await call(admin, "GET", "/api/monitor/gaps")).data.items
  .find((item) => item.requestIds.includes(structuredScopeRequest.data.id));
assert(structuredScopeGap?.status === "OPEN", "Structured-scope request did not retain its initial gap.");
const wrongDepartmentCapability = await call(admin, "POST", "/api/monitor/capabilities", {
  requestId: `e2e-wrong-department-capability-${runId}`,
  name: "Synthetic source for another department",
  objectType: structuredScopeObjectType,
  scope: { ...structuredScope, department: "finance" },
  sourceType: "sample",
  sourceRef: "fixture://wrong-department",
});
assert(wrongDepartmentCapability.status === 201, "Wrong-department capability fixture was rejected.");
const wrongDepartmentRecheck = await call(admin, "POST",
  `/api/monitor/gaps/${structuredScopeGap.id}/rechecks`, {
    requestId: `e2e-wrong-department-recheck-${runId}`, expectedVersion: structuredScopeGap.version,
  });
assert(wrongDepartmentRecheck.status === 202, "Wrong-department recheck was not accepted.");
const wrongDepartmentResult = await waitForOperation(admin, wrongDepartmentRecheck.data.operationId);
assert(wrongDepartmentResult.status === "DONE" && wrongDepartmentResult.result?.status === "OPEN"
  && wrongDepartmentResult.result?.available === false,
  "A source from a different structured scope incorrectly closed the gap.");
structuredScopeGap = (await call(admin, "GET", "/api/monitor/gaps")).data.items
  .find((item) => item.id === structuredScopeGap.id);
const matchingScopeCapability = await call(admin, "POST", "/api/monitor/capabilities", {
  requestId: `e2e-matching-structured-scope-capability-${runId}`,
  name: "Synthetic source for the exact department scope",
  objectType: structuredScopeObjectType,
  scope: structuredScope,
  sourceType: "sample",
  sourceRef: "fixture://matching-department",
});
assert(matchingScopeCapability.status === 201, "Matching structured-scope capability fixture was rejected.");
const matchingScopeRecheck = await call(admin, "POST",
  `/api/monitor/gaps/${structuredScopeGap.id}/rechecks`, {
    requestId: `e2e-matching-structured-scope-recheck-${runId}`, expectedVersion: structuredScopeGap.version,
  });
assert(matchingScopeRecheck.status === 202, "Matching structured-scope recheck was not accepted.");
const matchingScopeResult = await waitForOperation(admin, matchingScopeRecheck.data.operationId);
assert(matchingScopeResult.status === "DONE" && matchingScopeResult.result?.status === "RESOLVED",
  "An exact structured-scope capability did not resolve the gap.");

const rules = (await call(admin, "GET", "/api/monitor/rules")).data.items;
const collectors = (await call(admin, "GET", "/api/monitor/collectors")).data.items;
const botDraftRule = trialResult.result?.draftStatus === "PENDING_REVIEW"
  ? rules.find((item) => item.id === trialResult.result.ruleId) : undefined;
const botDraftRuleVersion = botDraftRule?.versions.find((version) => version.version === trialResult.result?.ruleVersion);
const botDraftContainsUnknownCheck = Array.isArray(botDraftRuleVersion?.definition?.checks)
  && botDraftRuleVersion.definition.checks.some((check) => check.outcome === "UNKNOWN");
if (trialResult.result?.botId) {
  assert(trialResult.result.draftStatus === "PENDING_REVIEW" && trialResult.result.validation === "accepted"
    && trialResult.result.ruleEntityStatus === "DRAFT" && botDraftRule?.status === "DRAFT"
    && botDraftRule.versions.some((version) => version.version === trialResult.result.ruleVersion && version.status === "PENDING_REVIEW"),
    "A valid Bot rule draft was not saved only as DRAFT/PENDING_REVIEW.");
  const botDraftCollector = collectors.find((item) => item.id === trialResult.result.collectorId);
  assert(trialResult.result.collectorDraftStatus === "PENDING_REVIEW"
    && trialResult.result.collectorEntityStatus === "DRAFT"
    && botDraftCollector?.status === "DRAFT"
    && botDraftCollector.currentVersion === trialResult.result.collectorVersion
    && botDraftCollector.versions.some((version) => version.version === trialResult.result.collectorVersion
      && version.status === "PENDING_REVIEW" && Number.isInteger(version.cadenceSeconds)
      && version.cadenceSeconds >= 10 && version.cadenceSeconds <= 86_400
      && JSON.stringify(version.definition.parameters ?? {}) === "{}"),
  "A valid Bot collector draft was not saved as a separate DRAFT/PENDING_REVIEW version.");
}
const rule = botDraftRule ?? rules.find((item) => item.summary === `request-group:${groupKey}`);
const collector = collectors.find((item) => item.name === `自动采集器 · ${groupKey.slice(0, 12)}`);
assert(rule && collector, "Trial did not create a rule and collector draft.");
const skillCatalog = await call(admin, "GET", `/api/monitor/capabilities?domain=${encodeURIComponent("研发发布")}`);
assert(skillCatalog.status === 200 && skillCatalog.data.items.some((item) => item.sourceType === "SKILL" && item.skillRef === "fixture://release-risk-review"),
  "Authorized users could not see the registered Skill reference.");
const invalidSkillVersion = await call(admin, "POST", `/api/monitor/rules/${rule.id}/versions`, {
  requestId: `e2e-invalid-skill-${runId}`,
  expectedVersion: rule.currentVersion,
  name: rule.name,
  definition: rule.versions.find((item) => item.version === rule.currentVersion)?.definition ?? {},
  skillRef: `fixture://not-registered-${runId}`,
});
assert(invalidSkillVersion.status === 422, "Unregistered Skill reference was accepted.");
const currentCollectorDefinition = collector.versions.find((item) => item.version === collector.currentVersion)?.definition ?? {};
const invalidCollectorParameters = await call(admin, "POST", `/api/monitor/collectors/${collector.id}/versions`, {
  requestId: `e2e-invalid-collector-parameters-${runId}`,
  name: collector.name,
  expectedVersion: collector.currentVersion,
  definition: { ...currentCollectorDefinition, parameters: { extra: "synthetic-must-not-echo" } },
});
assert(invalidCollectorParameters.status === 422
  && !JSON.stringify(invalidCollectorParameters.data).includes("synthetic-must-not-echo"),
  `Unregistered connector parameters were accepted or echoed in the error (status ${invalidCollectorParameters.status}, code ${invalidCollectorParameters.data?.error?.code ?? "none"}).`);
const executableCollectorDefinition = await call(admin, "POST", `/api/monitor/collectors/${collector.id}/versions`, {
  requestId: `e2e-executable-collector-definition-${runId}`,
  name: collector.name,
  expectedVersion: collector.currentVersion,
  definition: { ...currentCollectorDefinition, script: "return true" },
});
assert(executableCollectorDefinition.status === 422, "An unregistered executable collector definition field was accepted.");

for (const [kind, item] of [["rules", rule], ["collectors", collector]]) {
  const version = item.currentVersion;
  const review = await call(admin, "POST", `/api/monitor/${kind}/${item.id}/versions/${version}/reviews`, {
    requestId: `e2e-review-${kind}-${runId}`, expectedVersion: version, decision: "approve",
  });
  assert(review.status === 200, `${kind} approval failed (${review.status}).`);
}

const activateRule = () => call(admin, "POST", `/api/monitor/rules/${rule.id}/actions`, {
  requestId: `e2e-rule-activate-${crypto.randomUUID()}`, expectedVersion: rule.currentVersion, action: "activate",
});
const prematureActivation = await activateRule();
assert(prematureActivation.status === 409, "Rule dependency check did not block early activation.");
const collectorActivation = await call(admin, "POST", `/api/monitor/collectors/${collector.id}/actions`, {
  requestId: `e2e-collector-activate-${runId}`, expectedVersion: collector.currentVersion, action: "activate",
});
assert(collectorActivation.status === 200, `Collector activation failed (${collectorActivation.status}): ${JSON.stringify(collectorActivation.data)}.`);
const ruleActivation = await activateRule();
assert(ruleActivation.status === 200, `Rule activation failed (${ruleActivation.status}).`);

const objectRef = `release-${runId.slice(0, 12)}`;
const sourceEvent = await call(admin, "POST", `/api/monitor/sources/${capability.data.id}/events`, {
  requestId: `e2e-event-${runId}`,
  sourceEventId: `synthetic-${runId}`,
  objectType,
  objectRef,
  payload: { riskFlag: true, objectType: "forged_object_type", summary: "Synthetic risk fixture for local verification." },
});
assert(sourceEvent.status === 202, `Synthetic source event failed (${sourceEvent.status}).`);
const mismatchedSourceEvent = await call(admin, "POST", `/api/monitor/sources/${capability.data.id}/events`, {
  requestId: `e2e-mismatched-event-${runId}`,
  sourceEventId: `mismatched-${runId}`,
  objectType: "another_object_type",
  objectRef: `mismatched-${runId}`,
  payload: { riskFlag: true },
});
assert(mismatchedSourceEvent.status === 403, "A capability accepted an event for an unrelated object type.");
const eventResult = await waitForOperation(admin, sourceEvent.data.operationId);
assert(eventResult.status === "DONE", "Synthetic event worker did not complete.");
async function sendVerdictCase(label, payload) {
  const submitted = await call(admin, "POST", `/api/monitor/sources/${capability.data.id}/events`, {
    requestId: `e2e-${label}-${runId}`,
    sourceEventId: `synthetic-${label}-${runId}`,
    objectType,
    objectRef: `${label}-${runId.slice(0, 8)}`,
    payload,
  });
  assert(submitted.status === 202, `${label} source event failed (${submitted.status}).`);
  const operation = await waitForOperation(admin, submitted.data.operationId);
  assert(operation.status === "DONE", `${label} event worker did not complete.`);
  return `${label}-${runId.slice(0, 8)}`;
}
const passObjectRef = await sendVerdictCase("pass", { riskFlag: false, summary: "Synthetic no-risk fixture." });
const unknownObjectRef = await sendVerdictCase("unknown", { summary: "Synthetic evidence without a risk flag." });
const events = (await call(admin, "GET", "/api/monitor/events")).data.items;
const event = events.find((item) => item.title.includes(objectRef));
const passEventRecord = events.find((item) => item.title.includes(passObjectRef));
const unknownEventRecord = events.find((item) => item.title.includes(unknownObjectRef));
assert(event?.verdict === "RISK" && event.objectType === objectType && event.evidenceCount > 0, "Risk verdict, trusted object type, or evidence is missing.");
const clearSampleCompletedSafely = (passEventRecord?.verdict === "PASS" && passEventRecord.status === "RESOLVED")
  || (botDraftContainsUnknownCheck && passEventRecord?.verdict === "UNKNOWN" && passEventRecord.status === "OPEN");
assert(clearSampleCompletedSafely,
  "Clear sample must resolve as PASS, or remain UNKNOWN when the approved draft includes an explicit UNKNOWN check.");
assert(unknownEventRecord?.verdict === "UNKNOWN", "Missing-field sample did not remain UNKNOWN.");
const detail = await call(admin, "GET", `/api/monitor/events/${event.id}`);
assert(detail.status === 200 && detail.data.ticket && detail.data.evidence.length > 0
  && detail.data.notifications.some((item) => item.status === "DELIVERED"), "Ticket, evidence, or in-app receipt is missing.");
const notificationList = await call(admin, "GET", "/api/monitor/notifications");
const riskNotification = notificationList.data.items.find((item) => item.eventId === event.id);
assert(notificationList.status === 200 && riskNotification?.title && riskNotification.objectType === objectType
  && riskNotification.objectRef === objectRef && riskNotification.severity === event.severity
  && riskNotification.reason && riskNotification.evidenceAt && riskNotification.detailsAvailable === true,
  "Notification is missing event context, evidence time, or its authorized detail target.");
const passDetail = await call(admin, "GET", `/api/monitor/events/${passEventRecord.id}`);
const unknownDetail = await call(admin, "GET", `/api/monitor/events/${unknownEventRecord.id}`);
const clearSampleTicketMatchesVerdict = passEventRecord.verdict === "PASS"
  ? !passDetail.data.ticket : Boolean(passDetail.data.ticket);
assert(passDetail.status === 200 && clearSampleTicketMatchesVerdict && passDetail.data.evidence.length > 0,
  "Clear sample ticket lifecycle did not match its PASS/UNKNOWN verdict.");
assert(unknownDetail.status === 200 && unknownDetail.data.ticket && unknownDetail.data.evidence.length > 0, "UNKNOWN case lost its ticket or evidence.");

const viewer = await login("fixture-viewer");
const viewerNotifications = await call(viewer, "GET", "/api/monitor/notifications");
const viewerEvents = await call(viewer, "GET", "/api/monitor/events");
const viewerEventDetail = await call(viewer, "GET", `/api/monitor/events/${event.id}`);
const viewerEventAction = await call(viewer, "POST", `/api/monitor/events/${event.id}/actions`, {
  requestId: `e2e-viewer-event-action-${runId}`, action: "review", reason: "只读用户权限边界验收",
});
assert(viewerNotifications.status === 200 && viewerNotifications.data.items.some((item) => item.eventId === event.id)
  && viewerEvents.status === 200 && viewerEvents.data.items.some((item) => item.id === event.id
    && item.verdict === "RISK" && item.evidenceCount > 0)
  && viewerEventDetail.status === 200 && viewerEventDetail.data.evidence.length > 0
  && viewerEventDetail.data.event.evidenceCount === viewerEventDetail.data.evidence.length
  && viewerEventAction.status === 403,
  "Read-only viewer could not inspect scoped events/evidence or was allowed to mutate an event.");
const viewerRules = await call(viewer, "GET", "/api/monitor/rules");
const viewerCollectors = await call(viewer, "GET", "/api/monitor/collectors");
const viewerCapabilities = await call(viewer, "GET", "/api/monitor/capabilities");
assert(viewerRules.status === 200 && viewerRules.data.items.every((item) => item.versions.every((version) => !Object.hasOwn(version, "skillRef") && !Object.hasOwn(version, "skillSnapshot") && !Object.hasOwn(version, "notificationPolicy"))),
  "Viewer received private rule references or notification policies.");
assert(viewerCollectors.status === 200 && viewerCollectors.data.items.every((item) => item.versions.every((version) => !Object.hasOwn(version, "credentialRef"))),
  "Viewer received a collector credential reference.");
assert(viewerCapabilities.status === 200 && viewerCapabilities.data.items.every((item) => !Object.hasOwn(item, "skillRef")),
  "Viewer received a Skill source reference.");
const denied = await call(viewer, "POST", "/api/monitor/requests", { ...requestBody, requestId: `e2e-viewer-${runId}` });
assert(denied.status === 403, "Viewer write was not denied.");
const deniedClarification = await call(viewer, "POST", `/api/monitor/requests/${created.data.id}/clarifications`, {
  requestId: `e2e-viewer-clarification-${runId}`, answer: "viewer must not write",
});
assert(deniedClarification.status === 403, "Viewer clarification write was not denied.");
const logout = await call(viewer, "POST", "/api/monitor/logout");
const anonymousSession = await call(null, "GET", "/api/monitor/session");
assert(logout.status === 204 && anonymousSession.status === 401, "Logout did not clear the local session.");
const otherOrg = await login("fixture-other-org");
const crossTenant = await call(otherOrg, "GET", "/api/monitor/capabilities");
assert(crossTenant.status === 200 && crossTenant.data.items.length === 0, "Cross-tenant capability visibility leaked.");
const otherOrgNotifications = await call(otherOrg, "GET", "/api/monitor/notifications");
const otherOrgEventDetail = await call(otherOrg, "GET", `/api/monitor/events/${event.id}`);
const otherOrgHealth = await call(otherOrg, "GET", "/api/monitor/health");
const adminHealth = await call(admin, "GET", "/api/monitor/health");
const healthMetrics = adminHealth.data.metrics;
const expectedFreshness = healthMetrics.staleDataSources > 0 ? "STALE"
  : healthMetrics.activeDataSources > 0 && healthMetrics.unknownFreshnessDataSources === 0 ? "FRESH" : "UNKNOWN";
assert(otherOrgNotifications.status === 200 && otherOrgNotifications.data.items.length === 0
  && otherOrgEventDetail.status === 404, "Notification list or detail leaked across organizations.");
assert(otherOrgHealth.status === 200 && otherOrgHealth.data.metrics.sourceEvents === 0
  && otherOrgHealth.data.metrics.activeDataSources === 0
  && otherOrgHealth.data.metrics.freshDataSources === 0
  && otherOrgHealth.data.metrics.staleDataSources === 0
  && otherOrgHealth.data.metrics.unknownFreshnessDataSources === 0
  && otherOrgHealth.data.metrics.collectorPollJobs24h === 0
  && otherOrgHealth.data.metrics.botRateLimitedJobs === 0
  && otherOrgHealth.data.metrics.botRateLimitEvents24h === 0
  && otherOrgHealth.data.metrics.affectedRules === 0
  && otherOrgHealth.data.metrics.failedNotifications === 0
  && otherOrgHealth.data.metrics.unknownNotifications === 0,
  "Health metrics leaked across organizations.");
assert(adminHealth.status === 200
  && adminHealth.data.metrics.botConnectivity === "UNKNOWN"
  && adminHealth.data.metrics.sourceConnectivity === "UNKNOWN"
  && adminHealth.data.metrics.credentialValidity === "UNKNOWN"
  && adminHealth.data.issues.some((issue) => issue.id === "source-readiness"),
  "Unprobed Bot/source/credential status was not reported explicitly as unknown.");
assert(healthMetrics.sourceFreshness === expectedFreshness
  && healthMetrics.freshDataSources + healthMetrics.staleDataSources + healthMetrics.unknownFreshnessDataSources
    === healthMetrics.activeDataSources
  && (healthMetrics.staleDataSources === 0 || adminHealth.data.issues.some((issue) => issue.id === "stale-data-sources")),
  `Freshness status did not match registered source thresholds: ${JSON.stringify(healthMetrics)}.`);
const collectorPollJobs24h = healthMetrics.collectorPollJobs24h;
const expectedCollectorSuccessRate = collectorPollJobs24h === 0 ? null
  : Math.round(healthMetrics.successfulCollectorPollJobs24h / collectorPollJobs24h * 1_000) / 10;
assert(healthMetrics.collectorPollJobs24h === healthMetrics.successfulCollectorPollJobs24h + healthMetrics.failedCollectorPollJobs24h
  && healthMetrics.collectorSuccessRate24h === expectedCollectorSuccessRate
  && Number.isInteger(healthMetrics.oldestReadyJobWaitSeconds)
  && Number.isInteger(healthMetrics.botRateLimitedJobs)
  && Number.isInteger(healthMetrics.botRateLimitEvents24h)
  && Number.isInteger(healthMetrics.affectedRules),
  `Queue, collection, Bot throttle or affected-rule metrics were inconsistent: ${JSON.stringify(healthMetrics)}.`);

const parameterizedObjectType = `parameterized_${runId.slice(0, 8)}`;
const parameterizedRequest = await call(admin, "POST", "/api/monitor/requests", {
  requestId: `e2e-required-parameter-request-${runId}`,
  title: "Connector parameter readiness check",
  description: "A synthetic connector requiring a parameter must not be considered ready without it.",
  objectType: parameterizedObjectType,
  scope: "fixture project",
  timeWindow: { from: "2026-12-01", to: "2026-12-31" },
  desiredRisk: "Synthetic readiness test",
});
assert(parameterizedRequest.status === 201, "Required-parameter trial request could not be created.");
const parameterizedCapability = await call(admin, "POST", "/api/monitor/capabilities", {
  requestId: `e2e-required-parameter-capability-${runId}`,
  name: "合成必填参数数据源",
  objectType: parameterizedObjectType,
  scope: "fixture project",
  sourceType: "sample",
  sourceRef: "fixture://required-parameters",
  inputContract: {
    type: "object",
    required: ["workspace"],
    properties: { workspace: { type: "string", minLength: 1, maxLength: 80 } },
  },
});
assert(parameterizedCapability.status === 201, "Valid connector input contract was rejected.");
const parameterizedCollector = await call(admin, "POST", "/api/monitor/collectors", {
  requestId: `e2e-parameterized-collector-${runId}`,
  name: "合成参数化采集器",
  definition: {
    capabilityId: parameterizedCapability.data.id,
    objectType: parameterizedObjectType,
    parameters: { workspace: "fixture-project" },
    sampleEvents: [],
  },
});
assert(parameterizedCollector.status === 201, "Parameters matching the registered input contract were rejected at draft time.");
const parameterizedCollectorReview = await call(admin, "POST",
  `/api/monitor/collectors/${parameterizedCollector.data.id}/versions/1/reviews`, {
    requestId: `e2e-parameterized-collector-review-${runId}`, expectedVersion: 1, decision: "approve",
  });
assert(parameterizedCollectorReview.status === 200, "Valid parameterized collector draft could not be reviewed.");
const parameterizedCollectorActivation = await call(admin, "POST",
  `/api/monitor/collectors/${parameterizedCollector.data.id}/actions`, {
    requestId: `e2e-parameterized-collector-activate-${runId}`, expectedVersion: 1, action: "activate",
  });
assert(parameterizedCollectorActivation.status === 409
  && parameterizedCollectorActivation.data.error?.code === "CONNECTOR_PARAMETERS_UNSUPPORTED",
  "The fixture adapter silently ignored registered connector parameters.");
const parameterizedTrial = await call(admin, "POST", `/api/monitor/requests/${parameterizedRequest.data.id}/trials`, {
  requestId: `e2e-required-parameter-trial-${runId}`,
});
assert(parameterizedTrial.status === 202, "Required-parameter trial could not be submitted.");
const parameterizedTrialResult = await waitForOperation(admin, parameterizedTrial.data.operationId);
assert(parameterizedTrialResult.status === "DONE" && parameterizedTrialResult.result?.status === "GAPS",
  "A data source with an unsupplied required connector parameter was reported ready.");
const parameterizedGap = (await call(admin, "GET", "/api/monitor/gaps")).data.items
  .find((item) => item.requestIds.includes(parameterizedRequest.data.id));
assert(parameterizedGap?.status === "OPEN" && parameterizedGap.reason.includes("必填参数"),
  "The missing connector parameter was not preserved as an actionable gap.");

console.log(JSON.stringify({
  fixtureOnly: true,
  requestId: created.data.id,
  botDraftRuleId: trialResult.result?.ruleId ?? null,
  botDraftRuleVersion: trialResult.result?.ruleVersion ?? null,
  botDraftCollectorId: trialResult.result?.collectorId ?? null,
  botDraftCollectorVersion: trialResult.result?.collectorVersion ?? null,
  request: created.status,
  clarification: clarificationTrial.result.status,
  secondRawRequest: secondRequest.status,
  idempotentReplay: replay.status,
  idempotencyConflict: conflict.status,
  missingCapability: missingCapabilityTrial.result.status,
  sharedGapRequests: gap.requestIds.length,
  recheck: recheckResult.result.status,
  rejectedToolAsDataSource: toolRecheckResult.result.status,
  unsupportedSourceAdapter: unsupportedRecheckResult.result.status,
  unsupportedCollectorActivation: unsupportedCollectorActivation.status,
  invalidInputContract: invalidInputContract.status,
  invalidCollectorParameters: invalidCollectorParameters.status,
  requiredParameterTrial: parameterizedTrialResult.result.status,
  unsupportedFixtureParameters: parameterizedCollectorActivation.status,
  structuredScopeMismatch: wrongDepartmentResult.result.status,
  structuredScopeMatch: matchingScopeResult.result.status,
  resolvedTrial: trialResult.result.status,
  review: "rule and collector approved independently",
  activationDependency: prematureActivation.status,
  collectorActivation: collectorActivation.status,
  ruleActivation: ruleActivation.status,
  eventVerdict: event.verdict,
  replayVerdicts: [event.verdict, passEventRecord.verdict, unknownEventRecord.verdict],
  draftContainsUnknownCheck: botDraftContainsUnknownCheck,
  mismatchedSourceType: mismatchedSourceEvent.status,
  evidenceCount: detail.data.evidence.length,
  ticketCreated: Boolean(detail.data.ticket),
  notification: detail.data.notifications.find((item) => item.status === "DELIVERED")?.status,
  unregisteredSkillVersion: invalidSkillVersion.status,
  viewerWrite: denied.status,
  viewerEventAction: viewerEventAction.status,
  viewerReadOnlyEventEvidence: viewerEvents.data.items.some((item) => item.id === event.id)
    && viewerEventDetail.data.evidence.length > 0,
  logout: logout.status,
  anonymousAfterLogout: anonymousSession.status,
  viewerSensitiveFieldsRedacted: true,
  crossTenantCapabilityCount: crossTenant.data.items.length,
  crossTenantHealthSourceEvents: otherOrgHealth.data.metrics.sourceEvents,
  fixtureObjectType: objectType,
  fixtureCapabilityId: capability.data.id,
}));
