import { requestIntent, requestPrompt } from "./request-intent.ts";
import type { ChatReference } from "../../../../web/monitor/src/chat-contract.ts";
import type { Actor } from "../../../monitor/domain.ts";
import type { StoreTransaction } from "../../../monitor/store/types.ts";
import { prepareRequest, releaseScope } from "../../../monitor/request-analysis.ts";
import { registerDemand } from "../requests.ts";
import { requireRoles } from "../shared.ts";

/**
 * R7 (user run): a monitor request without a source said only "能力目录中没有…匹配的已启用数据源", so the owner
 * could not tell what to connect. Names the source the request needs, from its own words.
 */
function releaseStoryIntent(text:string) {
  return /发版|版本发布|发布版本/.test(text) && /用户故事/.test(text) && /完成/.test(text);
}

export function missingSourceLine(text: string): string {
  const repo = /(?:github\.com\/)?\b([A-Za-z0-9][\w.-]{0,38}\/[\w.-]{1,100})\b/.exec(text)?.[1];
  const branch = /([\w./-]{1,60})\s*分支/.exec(text)?.[1] ?? /\bbranch\s+([\w./-]{1,60})/i.exec(text)?.[1];
  if (/github|commit|提交|仓库|分支|\bPR\b|合并请求/i.test(text)) {
    const which = repo ? `GitHub 仓库 ${repo}` : "代码仓库";
    const missing = [!repo ? "哪个仓库" : "", !branch ? "哪个分支" : ""].filter(Boolean);
    return `还缺数据来源：${which}${branch ? `（${branch} 分支）` : ""}的提交记录。` +
      (missing.length ? `消息里没说${missing.join("和")}，补上会更准。` : "") +
      "我还读不到这个仓库的提交记录，暂时无法启用监控。";
  }
  return "还缺数据来源：能提供这件事数据的来源（系统、接口或文件）还没接入。";
}

export async function chatDemand(tx: StoreTransaction, actor: Actor, message: string,
  requestId: string, followingPrompt: boolean, readOnly: boolean) {
  if (followingPrompt && /^(?:算了|取消|先不建|不用了|不需要了|取消登记)[。！!]*$/.test(message)) {
    return { content: "已取消，未登记需求。", references: [] };
  }
  const intent = requestIntent(message, followingPrompt);
  if (!intent) return null;
  const references: ChatReference[] = [];
  if (!requireRoles(actor, "operator", "admin")) {
    return { content: "当前账号没有登记监控需求的权限。请检查权限设置。", references };
  }
  if (readOnly) return { content: "这次未登记监控需求。请稍后在主会话重发这条要求，我会先生成草稿供你审核。", references };
  const text = intent.content;
  if (!text) return { content: requestPrompt, references };

  // Keep the original wording for trial and review. Missing scope never grants
  // access to all sources, and relative thresholds are not calendar dates.
  const title = text.match(/^(?:需求名称|名称|标题)\s*[:：]\s*([^，,；;\n]+)/)?.[1]?.trim()
    || text.split(/[；;\n]/)[0]!.trim() || text;
  const object = text.match(/(?:^|[，,；;\n])\s*(?:业务对象|监控对象|对象)\s*[:：]\s*([^，,；;\n]+)/)?.[1]?.trim()
    || text.replace(/^(?:请|帮我)?(?:监控|检查|关注|当)/, "").split(/[，,；;。\n]|(?:在\s*)?\d+\s*(?:分钟|小时|秒)|(?:出现|发生|超过|低于|高于|连续|如果|一旦)/)[0]!.trim();
  const scope = text.match(/(?:^|[，,；;\n])\s*(?:业务范围|监控范围|范围)\s*[:：]\s*([^，,；;\n]+)/)?.[1]?.trim();
  const window = text.match(/(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2})?)\s*(?:至|到|~|～)\s*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2})?)/);
  const timeWindow: {from?:string;to?:string} = {};
  if (window) {
    const time = (s: string) => {
      const local = s.length===10 ? s+"T00:00" : s.replace(" ","T");
      const ms = Date.parse(local+":00+08:00");
      // Date.parse normalizes some invalid dates, such as February 30.
      return Number.isFinite(ms) && new Date(ms + 8*3600000).toISOString().startsWith(local) ? ms : NaN;
    };
    const from=time(window[1]!), to=time(window[2]!);
    if (!(from<to)) return {content:"未登记需求。请检查日期是否有效，结束时间须晚于开始时间。",references};
    timeWindow.from=new Date(from).toISOString();
    timeWindow.to=new Date(to).toISOString();
  }
  const stories = releaseStoryIntent(text);
  const item = await registerDemand(tx, actor, {
    requestId, title: stories ? "发版时检查用户故事完成情况" : title.slice(0, 100), description: message,
    objectType: stories ? "用户故事" : (object || title).slice(0, 120), scope: scope || (stories ? releaseScope : {}), timeWindow,
  }, "chat");
  if (!item) throw new Error("REQUEST_NOT_REGISTERED");
  references.push({kind:"request",id:String(item.id),title:String(item.title)});
  const plan = await prepareRequest(tx,String(item.id));
  const saved = `已登记监控需求「${item.title}」。`;
  if (plan.status === "FAILED") throw new Error(plan.reason);
  if (plan.status === "GAPS") {
    references.push({kind:"gap",id:plan.gapIds[0]!,title:"AI 述求"});
    return { content:saved+(stories ? "" : missingSourceLine(text))+plan.reason+"已记录到 AI 述求箱，监控尚未启用。"+
      "\n接入这个来源后，我会自动建采集器和告警规则的草稿，你在「监控」页审核后启用。", references };
  }
  const collector = plan.newCollector ? "新建采集器草稿" : "复用已有采集器";
  const rule = plan.newRule ? "新建规则草稿" : "复用已有规则";
  return {content:saved+`已匹配本地样本来源，${collector}，${rule}。新草稿须审核通过后启用。`, references};
}
