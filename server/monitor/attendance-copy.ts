import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import Papa from "papaparse";
import { storeAttachment } from "./conversation-files.ts";
import { csvLiteral } from "./local-tables.ts";
import { isBlockedByConstraint } from "./owner-constraints.ts";
import type { StoreTransaction } from "./store/types.ts";

export interface AttendancePlan {
  eventKey:string;
  fileId:string;
  headcount:number;
  capacity:number;
  sequenceColumn:string;
  maintainCopy:true;
  prepareInquiry:true;
}
export type AttendanceBinding=AttendancePlan & {digest:string};

export function conflict(message:string):never {
  throw Object.assign(new Error(message),{statusCode:409});
}

export function readCsv(bytes:Buffer) {
  if (bytes.length>8*1024*1024) conflict("原表过大。");
  const rows:string[][]=[];
  Papa.parse<string[]>(new TextDecoder("utf8",{fatal:true}).decode(bytes),{
    delimiter:",",skipEmptyLines:true,step({data,errors}) {
      if (errors.length || data.length>200 || rows.length>10000 || data.some(c=>c.includes("\0")) ||
          (rows.length && data.length!==rows[0]!.length)) conflict("表格不完整，未改动。");
      rows.push(data);
    }
  });
  if (!rows.length || new Set(rows[0]).size!==rows[0]!.length) conflict("需要唯一的列名。");
  return rows;
}

export async function loadAttendance(tx:StoreTransaction,plan:AttendancePlan) {
  if (!plan.maintainCopy || !plan.prepareInquiry) conflict("缺少维护授权。");
  const {organizationId,projectId,userId}=tx.scope;
  for (const kind of ["no_execute","stop_follow"] as const) {
    if ((await isBlockedByConstraint(tx,tx.scope,{kind,project:projectId,topic:plan.eventKey,subject:"attendance"})).blocked)
      conflict("已停止这项维护。");
  }
  const [file]=(await tx.query<{content:Buffer;chat_id:string|null}>(`SELECT content,chat_id FROM monitor_chat_files
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 FOR SHARE`,
    [organizationId,projectId,userId,plan.fileId])).rows;
  if (!file) conflict("找不到已授权的签到表。");
  const rows=readCsv(file.content);
  const index=rows[0]!.indexOf(plan.sequenceColumn);
  if (index<0 || rows.length!==plan.headcount+1 || rows.slice(1).some((r,i)=>r[index]!==String(i+1)))
    conflict("人数、序号和原表不一致。");
  return {rows,index,chat:file.chat_id,digest:createHash("sha256").update(file.content).digest("hex")};
}

export async function updateAttendance(tx:StoreTransaction,plan:AttendanceBinding,id:string,count:unknown,version:number) {
  if (typeof count!=="number" || !Number.isSafeInteger(count) || count<1 || count>10000) conflict("人数无效。");
  const {rows,index,chat,digest}=await loadAttendance(tx,plan);
  if (digest!==plan.digest) conflict("原表已变化，请重新核对。");
  if (rows.slice(count+1).some(row=>row.some((c,i)=>i!==index && c.trim())))
    conflict("缩减人数会遗漏已填写的信息，已保留原表。");
  const copy=rows.slice(0,count+1).map(row=>row.map(csvLiteral));
  while (copy.length<=count) copy.push(copy[0]!.map((_,i)=>i===index?String(copy.length):""));
  const data=Buffer.from("\ufeff"+Papa.unparse(copy));
  if (!isDeepStrictEqual(readCsv(data),copy)) conflict("副本复核未通过。");
  const outputId=await storeAttachment(tx,chat,`attendance:${id}:${version}`,{name:`签到表-${count}人-v${version}.csv`,
    mime:"text/csv",data:data.toString("base64")});
  const capacity=plan.capacity>=count ? "容量足够" : "容量不足，还差 "+(count-plan.capacity)+" 个位置";
  const text=`您好，参加人数已调整为 ${count} 人。请确认可容纳人数，并提供更新后的总价、包含项目、有效期和取消条件。谢谢。`;
  const draftId=await storeAttachment(tx,chat,`inquiry:${id}:${version}`,{name:`询价草稿-${count}人-v${version}.txt`,
    mime:"text/plain",data:Buffer.from(text).toString("base64")});
  return {outputId,draftId,note:`已核对 ${count} 个签到位置。场地可容纳 ${plan.capacity} 人，${capacity}。原报价不再适用。`};
}
