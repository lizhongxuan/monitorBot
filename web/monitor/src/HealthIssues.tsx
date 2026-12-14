import { useEffect, useRef, useState } from "react";
import { chatApi, request } from "./api";
import "./health-issues.css";

const help = {
  credential: ["凭证失效", "请管理员在原来源修复凭证。保留已有采集进度，待后续轮询成功后再确认恢复。"],
  source: ["来源读取失败", "核对采集器配置、访问权限与来源连通性。修复后查看同一采集器下一次轮询结果。"],
  unknown: ["提交未知", "只回查原操作。若仍未知，请联系管理员核对上游回执。连接恢复不会自动清除或重发。"],
  failed: ["明确失败", "按原操作核对失败对象和版本。仅管理员可对符合条件的 Bot 研判确认重提。"],
  limited: ["限流等待", "等待重试时间到达。后台会继续原任务，无需重复提交试跑。"],
  due: ["到期待领取", "包括限流窗口已结束的任务。长时间未推进时检查后台 Worker 是否运行。"],
  future: ["未来定时", "这里只列未到期的普通计划，不计入积压，限流等待单独列出。"],
};
const titles: Record<string, string> = {
  "collector.poll": "采集轮询", "request.trial": "需求试跑", "request.trial.inspect": "试跑回查",
  "source.event.evaluate": "事件研判", "source.event.bot_submit": "提交研判", "source.event.inspect": "研判回查",
  "gap.recheck": "缺口复检", "notification.deliver": "通知投递", "ticket.silence.expire": "静默到期",
};
type Category = keyof typeof help;
interface Item {
  id: string; operationId: string | null; kind: string; subject: string | null; updatedAt: string; scheduledAt: string | null;
  expectedVersion: number | null; ruleVersions: number[];
}
interface Group { category: Category; total: number; offset: number; items: Item[] }
interface Snapshot { groups: Group[]; observedAt: string }
const date = (value: string) => new Date(value).toLocaleString("zh-CN", { hour12: false });

export function HealthIssues() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [selected, setSelected] = useState<Category>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [confirm, setConfirm] = useState<{ id: string; requestId: string }>();
  const pending = useRef(false);
  const current = snapshot?.groups.find(group => group.category === selected) ?? snapshot?.groups.find(group => group.total > 0);
  async function load(category?: Category, offset = 0, signal?: AbortSignal) {
    setLoading(true); setError(""); setConfirm(undefined);
    try {
      const query = category ? "?category=" + category + "&offset=" + offset : "";
      const next = await request<Snapshot>("/api/monitor/health/issues" + query, signal ? { signal } : {});
      if (!signal?.aborted) { setSnapshot(next); setSelected(category); }
    } catch (e) {
      if (!signal?.aborted) { setSnapshot(undefined); setError(e instanceof Error ? e.message : "故障明细读取失败"); }
    } finally { if (!signal?.aborted) setLoading(false); }
  }
  useEffect(() => {
    const signal = new AbortController();
    void load(undefined, 0, signal.signal);
    return () => signal.abort();
  }, []);

  async function inspect(item: Item) {
    if (!item.operationId || pending.current) return;
    pending.current = true; setLoading(true); setFeedback(""); setConfirm(undefined);
    try {
      const task = await chatApi.task(item.operationId);
      setFeedback(task.title + " · " + task.summary + " · " + date(task.updatedAt));
      await load(current?.category, current?.offset);
    } catch (e) { setFeedback(e instanceof Error ? e.message : "回查失败，请稍后再试。"); }
    finally { pending.current = false; setLoading(false); }
  }

  async function retry(item: Item) {
    if (!confirm || confirm.id !== item.id || !item.expectedVersion || !item.operationId || current?.category !== "failed" || pending.current) return;
    pending.current = true; setLoading(true); setFeedback("");
    try {
      await request("/api/monitor/operations/" + encodeURIComponent(item.operationId) + "/retries", {
        method: "POST", body: JSON.stringify({ requestId: confirm.requestId, expectedVersion: item.expectedVersion, confirmResubmission: true }),
      });
      setFeedback("原操作已重新排队。请在长任务中核对最终结果。");
    } catch (e) {
      setFeedback((e instanceof Error ? e.message : "未拿到重提回执。") + " 请先回查原操作，勿重复提交。");
    } finally {
      await load("failed"); pending.current = false;
    }
  }

  return <section className="mb-issues" aria-label="故障分流" aria-busy={loading}>
    <header><h3>故障分流与排期</h3>
      {snapshot && <small>更新于 {date(snapshot.observedAt)}</small>}
      <button disabled={loading} onClick={() => { setFeedback(""); void load(current?.category); }}>刷新明细</button>
    </header>
    {error && <p role="alert">{error}</p>}
    {feedback && <p role="status">{feedback}</p>}
    {snapshot && <div className="mb-issues-tabs">{snapshot.groups.map(group =>
      <button key={group.category} disabled={loading} aria-pressed={current?.category === group.category}
        onClick={() => { setSelected(group.category); setConfirm(undefined); setFeedback(""); }}>
        {help[group.category][0]} <b>{group.total}</b>
      </button>)}</div>}
    {current && <>
      <p>{help[current.category][1]}</p>
      {current.items.map(item => <article key={item.id}>
        <div><strong>{item.subject || titles[item.kind] || "项目任务"}</strong>
          <small>{item.subject && titles[item.kind] ? titles[item.kind] + " · " : ""}最近进展 {date(item.updatedAt)}
            {item.scheduledAt && " · 计划 " + date(item.scheduledAt)}</small>
          <small>{item.operationId ? "操作" : "记录"} {item.operationId || item.id}
            {item.ruleVersions.length > 0 && " · 规则 " + item.ruleVersions.map(v => "v" + v).join("、")}</small>
        </div>
        {item.operationId && <button disabled={loading} onClick={() => void inspect(item)}>回查原操作</button>}
        {current.category === "failed" && item.expectedVersion !== null && item.operationId && (
          confirm?.id === item.id ? <div className="mb-issues-confirm">
            <span>将按已保存的研判计划重新提交给 Bot。已核对对象、版本并确认服务恢复？</span>
            <button disabled={loading} onClick={() => setConfirm(undefined)}>取消</button>
            <button disabled={loading} onClick={() => void retry(item)}>确认重提</button>
          </div> : <button disabled={loading} onClick={() => setConfirm({ id: item.id, requestId: crypto.randomUUID() })}>核对后重提</button>
        )}
      </article>)}
      {!current.items.length && <small>本页没有匹配记录。</small>}
      {(current.offset > 0 || current.total > 10) && <footer>
        <button disabled={loading || !current.offset} onClick={() => void load(current.category, current.offset - 10)}>上一页</button>
        <button disabled={loading || current.offset + 10 >= current.total} onClick={() => void load(current.category, current.offset + 10)}>下一页</button>
      </footer>}
    </>}
    {loading && <small role="status">正在读取最新状态…</small>}
  </section>;
}
