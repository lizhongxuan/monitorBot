import { SourceDetails } from "./SourceDetails";
import type { VersionSummary } from "./types";
import type { ReviewItem } from "./review-associations";
import { runningCollector } from "./review-associations";

export function ReuseEvidence({ version, collectors, running, active }: {
  version: VersionSummary;
  collectors: ReviewItem[];
  running?: number | null | undefined;
  active: boolean;
}) {
  const { reuse, verification } = version;
  if (!reuse) return null;
  const collector = collectors.find(item => item.kind === "collectors" && item.id === reuse.collectorId);
  const actual = collector && runningCollector(collector);
  const compatible = actual && actual.version === reuse.version && actual.capabilityVersion === reuse.capabilityVersion;
  const original = active && running != null && running !== version.version;
  return <section aria-label="复用与验证" className="reuse-evidence">
    <strong>复用 {collector?.name ?? "原采集器"} · v{reuse.version}</strong>
    <span>每 {reuse.cadenceSeconds} 秒采集{reuse.freshnessSeconds ? " · 有效期 " + reuse.freshnessSeconds + " 秒" : ""}</span>
    <p>复用原因　{reuse.reason}</p>
    {!compatible && <p className="form-error">
      {collector ? "采集器已暂停或版本、授权有变化，请重新试跑。" : "未找到原采集器，请刷新后核对。"}
    </p>}
    {verification?.status === "FAILED" && <p className="form-error" role="alert">
      验证失败 · {verification.reason || "未能确认首批记录。"} {original ? "原规则 v" + running + " 仍在运行。" : ""}
    </p>}
    {verification?.status === "PASS" && compatible && <span>首批验证通过 · {verification.records} 条记录</span>}
    <SourceDetails label="审核详情">
      <p>数据能力 v{reuse.capabilityVersion}{reuse.freshnessSeconds ? "" : " · 未设置有效期"}</p>
      <p>采集器编号 · {reuse.collectorId}</p>
      {verification && <>
        {verification.status === "PASS" && !compatible && <p>历史验证通过 · {verification.records} 条记录</p>}
        <p>验证批次 · {verification.batchId}</p>
        <p>验证时间 · {new Date(verification.at).toLocaleString("zh-CN")}</p>
      </>}
    </SourceDetails>
  </section>;
}
