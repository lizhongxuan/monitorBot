import { useState } from "react";
import type { Selection } from "./files/FilePanel";
import type { LocalDeliveryView, LocalReceipt } from "./local-delivery-contract";
import { request } from "./api";
import "./local-delivery.css";

const money = (cents: number) => (cents / 100).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " 元";
function summary(r: LocalReceipt) {
  if (r.type === "merge")
    return `按${r.latestBy}去重后保留 ${r.keptRows} 条，${r.reviewRows ? `另有 ${r.reviewGroups} 组共 ${r.reviewRows} 条需要核对。` : "没有需要核对的记录。"}`;
  const result = r.recommended.length
    ? `${r.recommended.length > 1 ? "并列推荐" : "建议选"} ${r.recommended.join("、")}${r.total !== null ? `，含税总价 ${money(r.total)}` : ""}${r.savings && r.against ? `，比${r.against}省 ${money(r.savings)}` : ""}。`
    : "目前没有能确认符合条件的报价。";
  const cancel = r.freeUntil
    ? `${new Date(r.freeUntil).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })} 前可免费取消。`
    : "";
  return (
    result +
    cancel +
    (r.missing.length ? `${r.missing.join("、")}的含税总价还没核实。` : "") +
    r.otherIssues.join("") +
    r.thresholds.map((t) => `${t.name}的额外费用低于 ${money(t.below)} 才更便宜。`).join("") +
    (r.uncertain.length ? `${r.uncertain.join("、")}的报价需要核对。` : "")
  );
}
const time = (v: string) =>
  new Date(v).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
function Follow({ value }: { value: LocalDeliveryView }) {
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<number>();
  const { watch: w, revision, caseId } = value;
  if (!w) return null;
  const disabled = busy || pending === w.generation;
  const feedback = error ? (
    <div className="mb-error" role="alert">
      {error}
    </div>
  ) : disabled ? (
    <small role="status">正在核对状态…</small>
  ) : null;
  async function decide(action: "allow" | "decline" | "stop") {
    if (disabled || !w) return;
    setBusy(true);
    setError("");
    try {
      await request("/api/monitor/local-cases/" + caseId, {
        method: "POST",
        redirect: "error",
        body: JSON.stringify({ action, revision, generation: w.generation, ...(action === "allow" ? { folder } : {}) }),
      });
      setPending(w.generation);
    } catch (e) {
      setError(e instanceof Error ? e.message : "未收到操作结果，请核对当前状态。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {w.state === "pending" ? (
        <section className="mb-action">
          <div className="mb-action-text">
            <b>允许跟进补价吗？</b>
            <p>
              每 {w.minutes} 分钟读取指定文件夹的报价，{time(w.until)} 停止。{time(w.due)}{" "}
              还没收到就在这里提醒你，收到后{w.update ? "更新对比表和建议" : "只通知你，不改表"}
              。不跟进会保留当前这版。最后一次检查到结束之间可能有新报价。
            </p>
            <label>
              本机报价文件夹
              <input
                placeholder="粘贴文件夹的完整路径"
                autoComplete="off"
                value={folder}
                disabled={disabled}
                onChange={(e) => {
                  setError("");
                  setFolder(e.currentTarget.value);
                }}
              />
            </label>
            {feedback}
            <small>
              在访达选中报价文件夹，按 ⌥⌘C 复制路径。请只放本次报价和原件。仅读取本层 CSV 和 JSON，最多 32 份，共 8
              MB。不改原件，不预订。
            </small>
          </div>
          <footer>
            <button type="button" disabled={disabled} onClick={() => decide("decline")}>
              不跟进
            </button>
            <button
              type="button"
              className="mb-primary"
              disabled={disabled || !folder.trim()}
              onClick={() => decide("allow")}
            >
              允许读取并跟进
            </button>
          </footer>
        </section>
      ) : (
        <div className="local-check">
          {w.state === "active"
            ? "跟进中"
            : w.state === "declined"
              ? "未安排跟进，已有对比表仍可使用。"
              : w.state === "expired"
                ? "检查已到期"
                : "已停止检查"}
          {w.checked && ` · 上次查全 ${time(w.checked)}`}
          {w.next && ` · 下次 ${time(w.next)}`}
          {w.state === "active" && (
            <>
              {" "}
              · {time(w.until)} 结束　
              <button type="button" className="text-link" disabled={disabled} onClick={() => decide("stop")}>
                停止检查
              </button>
            </>
          )}
          {w.state === "expired" && w.checked && " · 此后未读取"}
          {w.problem && <div>{w.problem}</div>}
          {feedback}
        </div>
      )}
    </>
  );
}
export function LocalDelivery({ value, open }: { value: LocalDeliveryView; open: (s: Selection) => void }) {
  return (
    <div className="local-delivery">
      {!value.watchOnly && (
        <>
          <div>{summary(value.receipt)}</div>
          <button
            type="button"
            className="chat-file"
            aria-label={`打开 ${value.file.name} 第 ${value.revision} 版`}
            onClick={() => open(value.file)}
          >
            <b aria-hidden="true">CSV</b>
            <span>{value.file.name}</span>
            <small>第 {value.revision} 版</small>
          </button>
        </>
      )}
      <Follow value={value} />
    </div>
  );
}
