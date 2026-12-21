import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify, isDeepStrictEqual } from "node:util";
import Papa from "papaparse";
import { conflict,readCsv } from "./attendance-copy.ts";
import { storeAttachment } from "./conversation-files.ts";
import { acquireCopyLock, listDeliveryItems, releaseCopyLock, upsertDeliveryItem } from "./delivery-graph.ts";
import { csvLiteral } from "./local-tables.ts";
import { isBlockedByConstraint } from "./owner-constraints.ts";
import type { StoreTransaction } from "./store/types.ts";

export interface ExportReview {
  revision:number;
  originalId:string;
  sampleId:string;
  column:string;
  questionKey:string;
  mode:"review"|"repair_copy";
  codeVersion:string;
}

const sha=(data:string|Buffer)=>createHash("sha256").update(data).digest("hex");
// Only the server's own exporter runs. Uploaded files and identifiers are
// data, never JavaScript, a shell argument or an executable path.
const exporter=`export function exportRows({source,sample,column}) {
  if (source.length !== sample.length) throw new Error("Row count changed");
  return sample.map((row,i)=>row.map((cell,j)=>{
    if (i && j===column) {
      const original=source[i][j];
      if (typeof original!=="string" || !original.length) throw new Error("Missing original identifier");
      return original;
    }
    if (cell!==source[i][j]) throw new Error("Unrelated field changed");
    return cell;
  }));
}`;
const run=promisify(execFile);

export async function reviewExport(tx:StoreTransaction,taskId:string,plan:ExportReview) {
  const scope=tx.scope;
  const key=[scope.organizationId,scope.projectId,scope.userId,taskId];
  const task=(await tx.query<{chat_id:string|null}>(`SELECT parent_chat_id AS chat_id FROM monitor_tasks
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$5
      AND status IN ('QUEUED','RUNNING','CHECKING') AND (total_deadline_at IS NULL OR total_deadline_at>clock_timestamp())
    FOR UPDATE`,[...key,plan.revision])).rows[0];
  if (!task) conflict("任务已变更或停止。");
  for (const kind of ["no_execute","stop_follow"] as const)
    if ((await isBlockedByConstraint(tx,scope,{kind,taskId,project:scope.projectId,subject:"export"})).blocked)
      conflict("这项检查已停止。");
  const graph=await listDeliveryItems(tx,scope,taskId);
  const code=graph.find(i=>i.kind==="code" && i.versionHash===plan.codeVersion && i.status!=="stale");
  const question=graph.find(i=>i.kind==="question" && i.itemKey===plan.questionKey);
  if (!code || !question) conflict("缺少当前实现或接口约定。");
  const confirmed=question.status==="verified" && !!question.evidence.evidenceQuote && !!question.evidence.resolvedBy;
  const read=async(id:string)=>{
    const file=(await tx.query<{content:Buffer}>(`SELECT content FROM monitor_chat_files WHERE organization_id=$1
      AND project_id=$2 AND user_id=$3 AND id=$4 AND (chat_id IS NULL OR chat_id=$5) FOR SHARE`,
      [...key.slice(0,3),id,task.chat_id])).rows[0];
    if (!file) conflict("找不到指定的原表或样表。");
    return file.content;
  };
  const original=await read(plan.originalId),sample=await read(plan.sampleId);
  const source=readCsv(original),actual=readCsv(sample);
  const column=source[0]!.indexOf(plan.column);
  if (column<0 || !isDeepStrictEqual(source[0],actual[0])) conflict("样表和原表列名不一致。");
  const identifiers=source.slice(1).map(r=>r[column]!);
  const missing=!identifiers.length || identifiers.some(id=>!id.trim()) || new Set(identifiers).size!==identifiers.length;
  const expected=source.map(row=>row.map(csvLiteral));
  const differences=expected.filter((r,i)=>!isDeepStrictEqual(r,actual[i])).length+Math.max(0,actual.length-source.length);
  const digest=sha(JSON.stringify([taskId,plan,sha(original),sha(sample),question.evidence]));
  const save=(name:string,mime:string,data:string)=>storeAttachment(tx,task.chat_id,"review:"+digest+":"+name,
    {name,mime,data:Buffer.from(data).toString("base64")});
  let fixedId:string|undefined,moduleId:string|undefined;
  let test:Record<string,unknown>|undefined;
  if (plan.mode==="repair_copy" && confirmed && !missing && differences) {
    const lock=await acquireCopyLock(tx,scope,plan.sampleId,taskId,30000);
    if (!lock.acquired) conflict("已有另一个任务在维护此副本。");
    // IPC only, no personal workspace, inherited credentials or project code.
    const child=run(process.execPath,["--input-type=module","--eval",exporter+
      '\nconst rows=JSON.parse((await import("node:fs")).readFileSync(0,"utf8")); console.log(JSON.stringify(exportRows(rows)));'],
      {env:{},timeout:5000,maxBuffer:16*1024*1024,encoding:"utf8"});
    child.child.stdin?.on("error",()=>{}).end(JSON.stringify({source,sample:actual,column}));
    const {stdout}=await child.catch(()=>conflict("本机导出检查未通过。"));
    const csv="\ufeff"+Papa.unparse((JSON.parse(stdout) as string[][]).map(r=>r.map(csvLiteral)));
    const verified=readCsv(Buffer.from(csv));
    if (!isDeepStrictEqual(verified,expected)) conflict("编号或其他列不一致，未交付副本。");
    moduleId=await save("保留编号.mjs","text/javascript",exporter);
    fixedId=await save("导出修正副本.csv","text/csv",csv);
    if (!isDeepStrictEqual(readCsv(await read(fixedId)),expected) || sha(await read(moduleId))!==sha(exporter))
      conflict("副本回读未通过。");
    test={command:"node --input-type=module --eval",exitCode:0,passed:identifiers.length,skipped:0,
      implementation:sha(exporter),output:sha(csv)};
    await releaseCopyLock(tx,scope,plan.sampleId,taskId);
  }
  if (!(await tx.query(`SELECT FROM monitor_tasks WHERE id=$4 AND organization_id=$1 AND project_id=$2 AND user_id=$3
      AND (total_deadline_at IS NULL OR total_deadline_at>clock_timestamp())`,key)).rowCount)
    conflict("已过截止时间，未发布新结果。");
  const ready=confirmed && !missing && (!differences || !!fixedId);
  const detail=missing ? "原始编号缺失或重复，无法还原。请提供保留完整编号的原件。" :
    !confirmed ? "负责人尚未确认编号格式。请确认是否必须按原文保留前导零。" :
    fixedId ? "修正副本已逐行核对，原实现未改动。" :
    differences ? `有 ${differences} 行与原表不一致。请核实导出时是否保留编号原文并提供新版样表。` : "已按原表逐行核对。";
  const draftId=ready ? undefined : await save("待核对草稿.txt","text/plain",detail);
  const reportId=await save("导出核对.txt","text/plain",(ready?"样表核对通过。":"不宜送测。")+detail);
  await upsertDeliveryItem(tx,scope,{taskId,itemKey:"export-review",kind:"report",dependsOn:[code.itemKey,question.itemKey],
    versionHash:digest,status:missing?"blocked_missing_source":ready?"verified":"pending",
    evidence:{reportId,draftId,fixedId,moduleId,codeVersion:plan.codeVersion,original:sha(original),sample:sha(sample),differences,test}});
  return {ready,differences,reportId,draftId,fixedId,moduleId,test};
}
