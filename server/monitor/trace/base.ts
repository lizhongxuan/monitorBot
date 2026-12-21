// Read projections only. IDs are evidence, timestamps only order the display.
// Never project full JSON documents, conversation text, paths, arguments or provider errors.
import type { StoreTransaction } from "../store/types.ts";
export type Mode = "recent" | "turn" | "task" | "rule" | "collector" | "poll" | "source";
export type Options = { mode: Mode; id?: string; find?: string; issues?: boolean; limit: number; offset: number };
export type Row = Record<string, unknown>;
export class TraceError extends Error {}
export const project = "organization_id=$1 AND project_id=$2";
export const member = project+" AND user_id=$3";
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const ids = (values:unknown[]) => [...new Set(values.filter((x):x is string=>typeof x==="string" && uuid.test(x)))];

// Query text and labels are internal constants. Values are always bound.
export class Trace {
  readonly tx: StoreTransaction;
  readonly options: Options;
  readonly sections: Record<string,Row[]> = {};
  readonly truncated: string[] = [];
  readonly notes: string[] = [];
  constructor(tx:StoreTransaction, options:Options) {
    this.tx=tx;
    this.options=options;
  }
  async rows(sql:string, ...params:unknown[]) {
    const {organizationId,projectId,userId}=this.tx.scope;
    // Keep the first three placeholders identical for member and project projections.
    return (await this.tx.query<Row>("WITH actor AS (SELECT $3::text) "+sql,[organizationId,projectId,userId,...params])).rows;
  }
  async read(section:string, sql:string, ...params:unknown[]) {
    const {limit,offset}=this.options;
    const result=await this.rows(sql+" LIMIT "+(limit+1)+" OFFSET "+offset,...params);
    if (result.length>limit) { result.pop(); this.truncated.push(section); }
    if (result.length) this.sections[section]=result;
    return result;
  }
  // Stable anchor, independent of pagination through associated records.
  async anchor(name:string, sql:string, ...params:unknown[]) {
    const result=await this.rows(sql+" LIMIT 1",...params);
    if (!result.length) throw new TraceError("未找到可见记录。请用 recent 核对编号。");
    this.sections[name]=result;
    return result[0]!;
  }
}

