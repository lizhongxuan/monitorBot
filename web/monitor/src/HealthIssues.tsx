import { useEffect, useRef, useState } from "react";
import { chatApi, request } from "./api";
import { localTime } from "./health-model";

const help = {
  credential: ["凭证失效", "请管理员修复来源凭证，待下一次采集后确认。"],
  source: ["采集失败", "请检查来源连接、读取权限和采集设置。"],
  unknown: ["提交待确认", "先核对回执，避免重复提交。"],
  failed: ["操作失败", "核对原操作和规则版本后再决定是否重试。"],
  limited: ["等待限流重试", "系统会自动重试。"],
  due: ["等待执行", "若长时间未执行，请检查后台服务。"],
  future: ["定时计划", ""],
};
const titles: Record<string, string> = {
  "collector.poll": "定期采集", "request.trial": "需求试跑", "request.trial.inspect": "核对试跑",
  "source.event.evaluate": "事件研判", "source.event.bot_submit": "提交研判", "source.event.inspect": "核对研判",
  "gap.recheck": "缺口复检", "notification.deliver": "通知投递", "ticket.silence.expire": "静默到期",
};
type Category = keyof typeof help;
interface Item {
  id: string; operationId: string | null; kind: string; subject: string | null; updatedAt: string; scheduledAt: string | null;
  expectedVersion: number | null; ruleVersions: number[];
}
interface Group { category: Category; total: number; offset: number; items: Item[] }
interface Snapshot { groups: Group[] }
interface Confirm { id: string; version: number; requestId: string }
const pageSize = 10;

export function HealthIssues({ revision, onRetried }: { revision: number; onRetried: () => void }) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [page, setPage] = useState<{ category?: Category; offset: number }>({ offset: 0 });
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [inspection, setInspection] = useState<{ id: string; text: string }>();
  const [confirm, setConfirm] = useState<Confirm>();
  const pending = useRef(false);
  const disabled = loading || working;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true); setError(""); setConfirm(undefined); setInspection(undefined);
    const query = page.category ? "?category=" + page.category + "&offset=" + page.offset : "";
    request<Snapshot>("/api/monitor/health/issues" + query, { signal, timeoutMs: 15_000 }).then(next => {
      if (signal.aborted) return;
      const target = next.groups.find(group => group.category === page.category);
      if (target && page.offset > 0 && target.total <= page.offset) {
        // Items may have finished between requests. Don't strand the user on an empty last page.
        setPage({ category: target.category, offset: Math.max(0, Math.ceil(target.total / pageSize) - 1) * pageSize });
        return;
      }
      setSnapshot(next); setLoading(false);
    }).catch(e => {
      if (signal.aborted) return;
      setSnapshot(undefined); setLoading(false);
      setError(e instanceof Error ? e.message : "无法读取任务明细。");
    });
    return () => controller.abort();
  }, [revision, page]);

  async function inspect(item: Item) {
    if (!item.operationId || pending.current) return;
    if (inspection?.id === item.id) { setInspection(undefined); return; }
    setInspection({ id: item.id, text: "正在读取结果…" });
    const show = (text: string) => setInspection(previous => previous?.id === item.id ? { id: item.id, text } : previous);
    pending.current = true; setWorking(true); setFeedback(""); setConfirm(undefined);
    try {
      const task = await chatApi.task(item.operationId);
      show([task.title, task.summary, localTime(task.updatedAt)].filter(Boolean).join(" · "));
    } catch (e) { show(e instanceof Error ? e.message : "读取失败，请稍后再试。"); }
    finally { pending.current = false; setWorking(false); }
  }

  async function retry(item: Item) {
    if (!confirm || confirm.id !== item.id || confirm.version !== item.expectedVersion || !item.operationId || pending.current) return;
    pending.current = true; setWorking(true); setFeedback("");
    try {
      await request("/api/monitor/operations/" + encodeURIComponent(item.operationId) + "/retries", {
        method: "POST", body: JSON.stringify({ requestId: confirm.requestId, expectedVersion: confirm.version, confirmResubmission: true }),
        timeoutMs: 30_000,
      });
      setFeedback("已重新排队，可在长任务中查看结果。");
      onRetried();
    } catch (e) {
      setFeedback((e instanceof Error ? e.message : "未收到回执。") + " 请先核对原操作，勿重复提交。");
    } finally {
      pending.current = false; setWorking(false); setConfirm(undefined); setPage({offset: 0});
    }
  }

  const visible = snapshot?.groups.filter(group => group.total > 0) ?? [];
  if (snapshot && !loading && !visible.length && !feedback) return null;
  return <section className="hp-box hp-tasks" aria-label="任务明细" aria-busy={disabled}>
    {loading && <p role="status">正在读取任务…</p>}
    {error && <p role="alert">{error} <button onClick={() => setPage({offset: 0})}>重新读取</button></p>}
    {feedback && <p role="status">{feedback}</p>}
    {visible.map(({ category, total, items, offset }) => <details key={category}
      onToggle={e => { if (category === "failed" && !e.currentTarget.open) setConfirm(undefined); }}>
      <summary>{help[category][0]}<span>{total}</span></summary>
      {help[category][1] && <p>{help[category][1]}</p>}
      {items.map(item => <article key={item.id}>
        <div>
          <strong>{item.subject || titles[item.kind] || "项目任务"}</strong>
          <small>{item.subject && titles[item.kind] ? titles[item.kind] + " · " : ""}
            {item.scheduledAt ? "计划 " + localTime(item.scheduledAt) : "更新 " + localTime(item.updatedAt)}
            {item.ruleVersions.length > 0 && " · 规则 " + item.ruleVersions.map(v => "v" + v).join("、")}</small>
        </div>
        {item.operationId && <button disabled={disabled} aria-expanded={inspection?.id === item.id} onClick={() => void inspect(item)}>
          {inspection?.id === item.id ? "收起结果" : "查看结果"}
        </button>}
        {category === "failed" && typeof item.expectedVersion === "number" && item.expectedVersion > 0 && item.operationId && (
          confirm?.id === item.id ? <div className="hp-confirm">
            <span>确认服务已恢复，并按原规则重新提交研判？<small>操作编号 {item.operationId}</small></span>
            <button disabled={disabled} onClick={() => setConfirm(undefined)}>取消</button>
            <button disabled={disabled} onClick={() => void retry(item)}>确认重提</button>
          </div> : <button disabled={disabled}
            onClick={() => {
              setInspection(undefined); setFeedback("");
              if (item.expectedVersion) setConfirm({ id: item.id, version: item.expectedVersion, requestId: crypto.randomUUID() });
            }}>重新提交</button>
        )}
        {inspection?.id === item.id && <div className="hp-result" role="status">{inspection.text}
          <small>操作编号 {item.operationId}</small>
        </div>}
      </article>)}
      {total > pageSize && <footer>
        <button disabled={disabled || !offset} onClick={() => setPage({ category, offset: offset - pageSize })}>上一页</button>
        <span>{offset + 1}–{offset + items.length} / {total}</span>
        <button disabled={disabled || offset + pageSize >= total} onClick={() => setPage({ category, offset: offset + pageSize })}>下一页</button>
      </footer>}
    </details>)}
  </section>;
}
