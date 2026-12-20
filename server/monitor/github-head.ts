// A proposed source reads one public branch HEAD. No arbitrary URL,
// credentials, command or repository content comes from a model or a task file.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Manifest } from "./plugins.ts";

export const HEAD_OBJECT = "github_default_head";
export const HEAD_INTERVAL = 300;
// Older public polls recorded this exact diagnostic for both 403 and 429.
export const HEAD_RESTRICTED = "GitHub 限制了本次公开读取，请稍后重试或核对仓库访问权限。";
export const validSha = (value:string|null) => value && /^[0-9a-f]{40}$/i.test(value) ? value : null;

export const validDailyTime = (v: unknown): v is string =>
  typeof v === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v);

export function validRepository(value: unknown): value is string {
  return typeof value === "string" && /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i.test(value)
    && ![".", ".."].includes(value.split("/")[1]!);
}

// Check a structured selection against the full source text. A quoted prefix
// of another owner or repository must never direct the trial to a different URL.
export function quotesRepository(text: string, repo: string): boolean {
  if (!validRepository(repo)) return false;
  for (let at = text.indexOf(repo); at >= 0; at = text.indexOf(repo, at + 1)) {
    if (!/[a-z0-9_.-]/i.test(text[at - 1] ?? "") && !/[a-z0-9_.-]/i.test(text[at + repo.length] ?? "")) return true;
  }
  return false;
}

// Use short branch names, never revision expressions, globs, tags or paths supplied as URLs.
export function validBranch(value: unknown): value is string {
  return typeof value==="string" && value.length>0 && Buffer.byteLength(value)<=200
    && !/^[.-]|\.$|[\s\p{C}~^:?*\[\\]|\.\.|@\{/u.test(value)
    && value!=="@" && value!=="HEAD" && !value.startsWith("refs/")
    && value.split("/").every(part=>part && !part.startsWith(".") && !part.endsWith(".lock"));
}
export const branchLabel = (branch:unknown) => validBranch(branch) ? branch+" 分支" : "默认分支";
export function headManifest(repository:string, branch?:string):Manifest {
  if (!validRepository(repository) || (branch!==undefined && !validBranch(branch))) throw new Error("Invalid GitHub target");
  // Preserve existing approvals byte for byte. A named watch uses public Git ref
  // discovery: one anonymous GET, no code, ref resolution, credentials or push.
  const key=repository.toLowerCase()+(branch ? "\0"+branch : "");
  return {
    id:"github-"+createHash("sha256").update(key).digest("hex").slice(0,24),
    name:"GitHub",version:1,kind:"source",adapter:"http_poll",needs:[],
    provides:{objects:[HEAD_OBJECT], fields:branch ? ["repository","branch","sha"] : ["repository","sha"],
      ...(branch ? {branch} : {}),idField:"repository",mode:"snapshot",freshnessSeconds:HEAD_INTERVAL,minIntervalSeconds:HEAD_INTERVAL},
    endpoints:branch
      ? [{method:"GET",url:"https://github.com/"+repository+".git/info/refs",params:{service:"git-upload-pack"},rateLimitPerMinute:1}]
      : [{method:"GET",url:"https://api.github.com/repos/"+repository+"/commits",params:{per_page:1},rateLimitPerMinute:1}],
  };
}

export function headRepository(m:Manifest):string|undefined {
  const branch=m.provides?.branch;
  if (branch!==undefined && !validBranch(branch)) return;
  const pattern=branch ? /^https:\/\/github\.com\/([^/]+\/[^/]+)\.git\/info\/refs$/ : /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/commits$/;
  const repo=pattern.exec(m.endpoints[0]?.url ?? "")?.[1];
  return validRepository(repo) && isDeepStrictEqual(m,headManifest(repo,branch)) ? repo : undefined;
}

export function headScope(repository:string, branch?:string) {
  return {plugin:headManifest(repository,branch).id,description:repository,...(branch ? {branch} : {})};
}

export function headTarget(objectType:unknown,scope:Record<string,unknown>):string|undefined {
  const repo=scope.description, branch=scope.branch;
  if (branch!==undefined && !validBranch(branch)) return;
  return objectType===HEAD_OBJECT && validRepository(repo) && isDeepStrictEqual(scope,headScope(repo,branch)) ? repo : undefined;
}

export function headChecks(repository:string,branch?:string) {
  return [
    {id:"head-changed",field:"transition.hasPrevious",operator:"equals",value:true,outcome:"RISK",reason:repository+" "+branchLabel(branch)+"最新提交发生变化。"},
    {id:"first-head",field:"transition.hasPrevious",operator:"equals",value:false,outcome:"PASS",reason:"首次采集，记下当前提交作为基准。"},
  ];
}

// Git pkt-line lengths count bytes, not JS characters. Require a complete v0
// advertisement; a truncated response cannot prove that a ref was deleted.
export function advertisedHead(raw:string,branch:string):string|null|undefined {
  const bytes=Buffer.from(raw);
  if (!validBranch(branch) || !raw.startsWith("001e# service=git-upload-pack\n0000")) return;
  let sha:string|null=null;
  for(let offset=34;offset+4<=bytes.length;) {
    const prefix=bytes.toString("utf8",offset,offset+4);
    if (!/^[0-9a-f]{4}$/i.test(prefix)) return;
    const size=parseInt(prefix,16);
    if (size===0) return offset+4===bytes.length ? sha : undefined;
    if (size<5 || offset+size>bytes.length) return;
    const line=bytes.toString("utf8",offset+4,offset+size).split("\0",1)[0]!.replace(/\n$/,"");
    if (line.slice(41)==="refs/heads/"+branch) {
      if (sha || line[40]!==" " || !validSha(line.slice(0,40)) || /^0{40}/.test(line)) return;
      sha=line.slice(0,40);
    }
    offset+=size;
  }
}
