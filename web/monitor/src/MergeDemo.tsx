import { useEffect, useState, useRef } from "react";
import type { Selection } from "./files/FilePanel";
import { request } from "./api";
import { prepareAttachments } from "./composer-tools";
import type { MergeDemo, MergeOptions, DemoDecision } from "./merge-demo-contract";
import type { LocalDeliveryView } from "./local-delivery-contract";
import "./local-delivery.css";

const time = (at: string) =>
  new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const detail = (o: MergeOptions) =>
  `按「${o.groupBy}」去重，保留「${o.latestBy}」最新的一条，来源放在${o.sourceFirst ? "首列" : "原始列之后"}。缺时间或有冲突的整组留待核对。`;
type Files = NonNullable<DemoDecision["files"]>;
function Evidence({ value }: { value: MergeDemo }) {
  return (
    <details>
      <summary>{value.evidence?.length === 1 ? "查看示范依据" : "查看两次合表依据"}</summary>
      {value.evidence?.map((e) => (
        <p key={e.id}>
          {new Date(e.at).toLocaleString("zh-CN")} · {e.rows} 条输入 · 第 {e.version} 版
        </p>
      ))}
      <small>仅供此主对话手动复用，停用后保留已交付的文件。</small>
    </details>
  );
}

export function useMergeDemo(
  chat: string | undefined,
  refresh: string,
  open: (file: Selection) => void,
  saved: () => void,
) {
  const path = chat ? "/api/monitor/merge-demo/" + chat : "";
  const [data, setData] = useState<{ path: string; value: MergeDemo }>();
  const value = data?.path === path ? data.value : undefined;
  const [consent, showConsent] = useState(false);
  const [error, setError] = useState("");
  const [sync, setSync] = useState(false);
  const [busy, setBusy] = useState<DemoDecision["action"]>();
  const [editing, edit] = useState<MergeOptions>();
  const [sample, setSample] = useState<{ revision: number; files: Files; examples?: MergeDemo["examples"] }>();
  const [note, setNote] = useState("");
  const [expanded, expand] = useState(false);
  const selection = useRef<HTMLInputElement>(null);
  const op = useRef(0);
  const active = value?.state === "observing" || !!value?.trial;
  const allowed = value?.state === "off" || value?.state === "suggestion";
  useEffect(() => {
    setData(undefined);
    showConsent(false);
    setError("");
    setSync(false);
    setNote("");
    setBusy(undefined);
    edit(undefined);
    setSample(undefined);
    expand(false);
    return () => {
      op.current++;
    };
  }, [path]);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let reading = false;
    async function load() {
      if (reading || controller.signal.aborted) return;
      reading = true;
      const id = op.current;
      try {
        const next = await request<MergeDemo>(path, { signal: controller.signal });
        if (!controller.signal.aborted && id === op.current) {
          setData((prev) =>
            prev?.path === path && prev.value.revision > next.revision ? prev : { path, value: next },
          );
          setSync(false);
        }
      } catch {
        if (!controller.signal.aborted && id === op.current) setSync(true);
      } finally {
        reading = false;
      }
    }
    void load();
    const poll = active ? window.setInterval(load, 3000) : undefined;
    window.addEventListener("focus", load);
    return () => {
      controller.abort();
      clearInterval(poll);
      window.removeEventListener("focus", load);
    };
  }, [path, refresh, active, busy]);
  useEffect(() => {
    if (value?.state !== "draft" || sample?.revision !== value.revision || (!value.trial && sample.examples))
      setSample(undefined);
    if (!allowed) showConsent(false);
    if (value?.state !== "draft") edit(undefined);
  }, [value?.revision, !!value?.trial, allowed, value?.state]);
  const files = sample?.revision === value?.revision ? sample?.files : undefined;
  async function act(action: DemoDecision["action"], picked?: File[]) {
    if (!value || !path || (busy && action !== "stop")) return;
    const id = ++op.current;
    setBusy(action);
    setError("");
    setNote("");
    try {
      const input = picked
        ? (await prepareAttachments(picked, [], true)).map(({ name, data }) => ({ name, data }))
        : action === "try" || action === "edit"
          ? files
          : undefined;
      if (id !== op.current) return;
      if (action === "try" && input) setSample({ revision: value.revision, files: input });
      const body: DemoDecision = {
        action,
        revision: value.revision,
        ...(value.session ? { session: value.session } : {}),
        ...(action === "adopt" ? { evidence: value.evidence!.map((e) => e.id) } : {}),
        ...(action === "try" ? { options: editing ?? value.options!, files: input! } : {}),
        ...(action === "confirm" ? { files: files! } : {}),
      };
      const next = await request<MergeDemo>(path, {
        method: "POST",
        mode: "same-origin",
        redirect: "error",
        body: JSON.stringify(body),
      });
      if (id !== op.current) return;
      setData({ path, value: next });
      setSync(false);
      showConsent(false);
      setSample(input ? { revision: next.revision, files: input, examples: next.examples } : undefined);
      edit(action === "edit" ? next.options : undefined);
      expand(action === "edit" || action === "try");
      if (action === "confirm") saved();
      if (action === "stop") {
        saved();
        setNote(
          value.state === "suggestion"
            ? "已关闭合表建议。"
            : value.state === "observing"
              ? "示范已停止，未保留草稿。"
              : "已停用，已交付的文件仍可在对话文件里打开。",
        );
      }
    } catch (e) {
      if (id === op.current) setError(e instanceof Error ? e.message : "未收到操作结果，请先核对当前状态。");
    } finally {
      if (id === op.current) setBusy(undefined);
    }
  }
  const menu =
    path && allowed && !consent
      ? () => {
          setNote("");
          setError("");
          showConsent(true);
        }
      : undefined;
  const stop = (label: string) => (
    <button type="button" disabled={busy === "stop"} onClick={() => act("stop")}>
      {label}
    </button>
  );
  const primary = (label: string, click: () => void) => (
    <button type="button" className="mb-primary" disabled={!!busy} onClick={click}>
      {label}
    </button>
  );
  const feedback = (
    <>
      {busy && (
        <small role="status">
          {busy === "stop"
            ? "正在停止…"
            : busy === "try"
              ? "正在本机试跑并核对…"
              : busy === "confirm"
                ? "正在重新核对并保存…"
                : "正在更新…"}
        </small>
      )}
      {error && (
        <p className="mb-error" role="alert">
          {error}
        </p>
      )}
      {sync && <small role="status">暂时无法核对合表状态，恢复后将重试。</small>}
    </>
  );
  function suggestion(delivery: LocalDeliveryView) {
    const source = value?.evidence?.[0];
    if (
      !value ||
      value.state !== "suggestion" ||
      consent ||
      source?.caseId !== delivery.caseId ||
      source.version !== delivery.revision ||
      delivery.watchOnly
    )
      return null;
    return (
      <section className="merge-demo mb-action" aria-label="合表建议">
        <div>
          <b>最近两次用了相同的合表规则</b>
          <p>{detail(value.options!)}下次只要选表，试跑后由你逐次确认。不再建议后仍可主动示范。</p>
          <Evidence value={value} />
        </div>
        {feedback}
        <footer>
          {stop("不再建议")}
          {primary("查看草稿", () => act("adopt"))}
        </footer>
      </section>
    );
  }
  function content(v: MergeDemo) {
    if (consent && allowed)
      return (
        <>
          <div>
            <b>示范一次合表</b>
            <p>
              仅观察此对话中接下来 30
              分钟内的一次新合表。示范只记去重列、时间列、来源位置和操作依据，不录屏、不记键鼠、原话或文件内容。随时可停。
            </p>
          </div>
          <footer>
            <button
              type="button"
              disabled={!!busy}
              onClick={() => {
                setError("");
                showConsent(false);
              }}
            >
              取消
            </button>
            {primary("开始示范", () => act("observe"))}
          </footer>
        </>
      );
    if (v.state === "observing")
      return (
        <header role="status">
          <span>
            <b>正在观察一次合表</b> · {time(v.until!)} 自动结束。照常附表并说明怎么合。
          </span>
          {stop("停止示范")}
        </header>
      );
    if (v.state === "stale" || v.state === "unsafe" || v.state === "expired")
      return (
        <header>
          <span>
            {v.state === "stale"
              ? "来源已变更或已遗忘，原规则已停用。"
              : v.state === "unsafe"
                ? "列名可能包含敏感信息，示范已停止并丢弃。"
                : "示范已过期，没有记录操作。"}
          </span>
          {stop("知道了")}
        </header>
      );
    if (v.state !== "draft")
      return note ? (
        <header role="status">
          {note}
          <button type="button" onClick={() => setNote("")}>
            知道了
          </button>
        </header>
      ) : null;
    const file = v.file;
    const trial = v.trial;
    const o = v.options!;
    const compact = file && !expanded && !trial;
    return (
      <>
        <header>
          <div>
            {file ? (
              <>
                <b>已保存 </b>
                <button type="button" className="text-link" onClick={() => open(file)}>
                  {file.name}
                </button>{" "}
                · 未安排自动执行
              </>
            ) : (
              <b>{v.evidence?.length === 1 ? "观察已结束 · " : ""}合表草稿</b>
            )}
          </div>
          {compact && (
            <button type="button" onClick={() => expand(true)}>
              再次合表
            </button>
          )}
          {stop(file ? "停用规则" : "丢弃草稿")}
        </header>
        {!compact && (
          <>
            {editing ? (
              <div className="merge-fields">
                <label>
                  去重列
                  <input
                    value={editing.groupBy}
                    maxLength={40}
                    disabled={!!busy}
                    autoComplete="off"
                    onChange={(e) => edit({ ...editing, groupBy: e.target.value })}
                  />
                </label>
                <label>
                  时间列
                  <input
                    value={editing.latestBy}
                    maxLength={40}
                    disabled={!!busy}
                    autoComplete="off"
                    onChange={(e) => edit({ ...editing, latestBy: e.target.value })}
                  />
                </label>
                <label>
                  来源位置
                  <select
                    value={editing.sourceFirst ? "first" : "last"}
                    disabled={!!busy}
                    onChange={(e) => edit({ ...editing, sourceFirst: e.target.value === "first" })}
                  >
                    <option value="first">首列</option>
                    <option value="last">原始列之后</option>
                  </select>
                </label>
              </div>
            ) : (
              <div>
                <p>{detail(o)}</p>
                <Evidence value={v} />
              </div>
            )}
            {trial ? (
              <div>
                <b>试跑通过</b> · {files?.map((f) => f.name).join("、")} 共 {trial.inputRows} 条，保留 {trial.keptRows}{" "}
                条，去掉 {trial.droppedRows} 条重复记录，
                {trial.reviewRows
                  ? `另有 ${trial.reviewGroups} 组共 ${trial.reviewRows} 条需要核对。`
                  : "没有需要核对的记录。"}
                {files && sample?.examples?.length ? (
                  <details>
                    <summary>查看试跑样例</summary>
                    {sample.examples.map((row) => (
                      <p key={row.decision}>
                        {files[row.file]?.name} 第 {row.row} 条 ·{" "}
                        {{ keep: "保留", review: "需要核对", drop: "已去重" }[row.decision]}
                      </p>
                    ))}
                  </details>
                ) : null}
                <p>
                  {files
                    ? `${time(trial.until)} 前确认，只在本对话保存一份 CSV，不改原件。`
                    : "本页没有保留文件，请重新选择并试跑。"}
                </p>
              </div>
            ) : files ? (
              <small>已保留本页选择 · {files.map((f) => f.name).join("、")}。确认前不保存文件。</small>
            ) : (
              <small>只试跑你新选的 2 至 8 份 CSV、TSV 或 XLSX，合计不超过 8 MB。每次由你确认后才保存结果。</small>
            )}
            <input
              type="file"
              hidden
              ref={selection}
              accept=".csv,.tsv,.xlsx"
              multiple
              aria-label="选择试跑新表"
              onChange={(e) => {
                const files = Array.from(e.currentTarget.files ?? []);
                e.currentTarget.value = "";
                if (files.length) void act("try", files);
              }}
            />
            <footer>
              {file && !trial && (
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => {
                    edit(undefined);
                    expand(false);
                  }}
                >
                  收起
                </button>
              )}
              {!editing && (
                <button type="button" disabled={!!busy} onClick={() => (trial ? act("edit") : edit(o))}>
                  {trial && !files ? "重新选择" : "修改规则"}
                </button>
              )}
              {!trial && files && (
                <button type="button" disabled={!!busy} onClick={() => selection.current?.click()}>
                  更换文件
                </button>
              )}
              {trial
                ? files && primary("确认生成这一次", () => act("confirm"))
                : files
                  ? primary("重新试跑", () => act("try"))
                  : primary("选新表试跑", () => selection.current?.click())}
            </footer>
          </>
        )}
      </>
    );
  }
  const block = value && content(value);
  const panel = block ? (
    <section className="merge-demo mb-action" aria-label="合表示范">
      {block}
      {feedback}
    </section>
  ) : null;
  return { menu, panel, suggestion };
}
