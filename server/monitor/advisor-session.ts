import { DEV_ADVISOR_V1, getActiveExpert, validateReportFields, type DevTradeoffReport } from "./dev-expert.ts";
import type { StoreTransaction } from "./store/types.ts";

// Never resurrect a retired version. First use installs only the built-in
// read-only protocol, under the same owner as the conversation.
export async function currentAdvisor(tx:StoreTransaction, initialize=false) {
  const {organizationId,projectId,userId}=tx.scope;
  if (initialize) await tx.query(`INSERT INTO monitor_expert_versions
    (organization_id,project_id,user_id,slug,version,manifest)
    SELECT $1,$2,$3,$4,1,$5 WHERE NOT EXISTS (SELECT FROM monitor_expert_versions
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND slug=$4)
    ON CONFLICT DO NOTHING`,[organizationId,projectId,userId,DEV_ADVISOR_V1.slug,DEV_ADVISOR_V1]);
  const current=await getActiveExpert(tx,tx.scope,DEV_ADVISOR_V1.slug);
  if (!current || !current.manifest.toolScope || Object.values(current.manifest.toolScope).some(Boolean)) return;
  return {id:current.id,version:current.version,method:current.manifest.method};
}

const budget={timeBudget:"2天",costBudget:"无新增支出"};
export const advisorExample = {action:"answer",text:"建议先做局部校验。先用一周记录核对错漏，暂缓整体改造。",
  report:{budget,primaryRecommendation:"局部校验",alternatives:[
    {name:"维持现状",isBaseline:true,summary:"省开发时间，仍需手查"},
    {name:"局部校验",summary:"改动小，仍需人工复核"},
    {name:"整体改造",summary:"覆盖更多，但工期不足"}],
    localEvidence:[{source:"本人陈述",version:"本轮",date:"2026-12-21",applicability:"单人维护"}],
    publicEvidence:[],cost:"半天",risks:["缺少真实错漏统计"],missingData:["错漏率"],confidence:"low",
    nonGuarantees:["无法保证清零"],verificationPlan:"同一批数据对照复核"}};

export function advisorPrompt(method:string) {
  return "你是只读开发专家。仅给建议，禁止执行、调用工具或承诺操作。方法为 "+method+
    "。只依据本人给出的信息，公开资料须有已提供的出处和日期，缺少时 publicEvidence 留空，列出缺口，不编造。列反证和适用范围。"+
    "在 report.budget 统一声明 timeBudget 和 costBudget。各方案中不重复这两个字段，实际投入估算只写在 summary。按同一时间和预算比较维持现状和至少两个不同备选。text 是给本人的完整简短结论，包含各方案、代价、风险、证据和验证办法。report 是供复核的结构化依据。"+
    "仅输出 JSON，示例仅演示结构，不得套用其中的事实或预算。"+JSON.stringify(advisorExample)+
    '。关键信息不足时可只问一个问题，格式 {"action":"ask","text":"这次可投入多少时间？"}。\n';
}

export function readAdvisorAnswer(value:unknown):DevTradeoffReport|undefined {
  if (!value || typeof value!=="object") return;
  const {budget,...raw}=value as DevTradeoffReport & {budget?:typeof advisorExample.report.budget};
  if (!Array.isArray(raw.alternatives) || !raw.alternatives.every(o=>o && typeof o.summary==="string" && o.summary.trim())) return;
  if (budget && (!budget.timeBudget || !budget.costBudget || raw.alternatives.some(o=>
      (o.timeBudget!==undefined && o.timeBudget!==budget.timeBudget) ||
      (o.costBudget!==undefined && o.costBudget!==budget.costBudget)))) return;
  const report=budget ? {...raw,alternatives:raw.alternatives.map(o=>({...o,timeBudget:budget.timeBudget,costBudget:budget.costBudget}))} :raw;
  return validateReportFields(report).valid ? report : undefined;
}
