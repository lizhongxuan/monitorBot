import { useEffect, useRef, useState } from "react";
import { chatApi, request } from "./api";
import { localTime } from "./health-model";

const help = {
  credential: ["需要重新授权", "重新授权后，下次检查会再试一次。"],
  source: ["检查失败", "请先确认能打开这个来源，并且有权查看它。"],
  unknown: ["结果还没确认", "先查看结果，避免重复提交。"],
  failed: ["操作失败", "先查看上次的操作和结果，再决定是否重试。"],
  limited: ["等待自动重试", "暂时达到使用上限，不用重新提交。"],
  due: ["正在排队", "不用重复提交。"],
  future: ["接下来的安排", ""],
};
const titles: Record<string, string> = {
  "collector.poll": "定时检查", "request.trial": "需求试跑", "request.trial.inspect": "核对试跑",
  "source.event.evaluate": "异常研判", "source.event.bot_submit": "提交研判", "source.event.inspect": "核对研判",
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

/** Both detail sections share one scoped snapshot and one retry confirmation. */
export function useHealthIssues(enabled: boolean, revision: number, onRetried: () => void) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [page, setPage] = useState<{ category?: Category; offset: number }>({ offset: 0 });
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [inspection, setInspection] = useState<{ id: string; text: string }>();
  const [confirm, setConfirm] = useState<Confirm>();
  const pending = useRef(false);
  const result = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (feedback || error) result.current?.scrollIntoView({ block: "nearest" });
  }, [feedback, error]);
  const disabled = loading || working;

  useEffect(() => {
    if (!enabled) { setSnapshot(undefined); return; }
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
  }, [enabled, revision, page]);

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
      setFeedback("已重新排队，请稍后刷新查看结果。");
      onRetried();
    } catch (e) {
      setFeedback((e instanceof Error ? e.message : "未收到回执。") + " 请先核对原操作，勿重复提交。");
    } finally {
      pending.current = false; setWorking(false); setConfirm(undefined); setPage({offset: 0});
    }
  }

  const status = enabled && ((loading && !snapshot) || error || feedback) && <div className="hp-tasks">
    {loading && !snapshot && <p role="status">正在读取运行明细…</p>}
    {error && <p role="alert" ref={result}>{error} <button onClick={() => setPage({offset: 0})}>重新读取</button></p>}
    {feedback && <p role="status" ref={error ? undefined : result}>{feedback}</p>}
  </div>;

  function list(...categories: Category[]) {
    const visible = snapshot?.groups.filter(group => group.total > 0 && categories.includes(group.category));
    if (!enabled || !visible?.length) return null;
    return <section className="hp-tasks" aria-label="相关记录" aria-busy={disabled}>
      {visible.map(({ category, total, items, offset }) => <details key={category} data-record={category}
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
  return { status, list, cancelConfirmation: () => setConfirm(undefined) };
}
