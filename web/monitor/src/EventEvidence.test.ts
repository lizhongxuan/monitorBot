import { expect, it } from "vitest";
import { evidencePreview } from "./EventEvidence";
import type { EventDetail } from "./types";

function sample(): EventDetail {
  const observedAt = "2026-12-14T10:49:00Z";
  const reason = "demo-user-02 在 5 分钟内连续 3 次连接失败";
  return {
    event: { id: "event", title: "模拟连接 · " + reason, status: "OPEN", verdict: "RISK",
      observedAt, objectType: "connection_attempt", evidenceCount: 4, severity: "HIGH", ruleVersion: 1 },
    ticket: null, notifications: [], actions: [],
    verdicts: [{ status: "RISK", createdAt: observedAt, ruleVersion: 1, reason, evidenceIds: ["4", "2", "3"] }],
    evidence: ["4", "1", "2", "3"].map(id => ({
      id, observedAt, title: "证据 hash", source: "source", version: null,
      excerpt: "demo-user-02 · 2026-12-14T10:4" + id + ":00.000Z · some-request-id · 失败 · 规则 v1 · 采集 v1",
    })),
  };
}

it("只显示最新研判关联的三次连接，按实际发生时间排列，省略重复标题和请求编号", () => {
  const detail = sample();
  const view = evidencePreview(detail);
  expect(view.reason).toBeUndefined();
  expect(view.rows.map(item => item.id)).toEqual(["2", "3", "4"]);
  expect(view.rows[0]).toMatchObject({ at: "2026-12-14T10:42:00.000Z", text: "demo-user-02 · 连接失败" });
  expect(detail.evidence[0]!.excerpt).toContain("some-request-id");
});

it("复评没有新证据或只返回部分证据时不拿历史证据补齐", () => {
  const detail = sample();
  detail.verdicts.unshift({status: "UNKNOWN", reason: "还需要新记录", evidenceIds: [], createdAt: detail.event.observedAt, ruleVersion: 1});
  expect(evidencePreview(detail)).toMatchObject({ reason: "还需要新记录", total: 0, rows: [] });
  detail.verdicts[0]!.evidenceIds = ["4", "other"];
  detail.evidence[0]!.excerpt = "demo-user-02 · 2026-12-14T10:43:00Z · sample · 连接成功";
  expect(evidencePreview(detail)).toMatchObject({missing: 1, total: 2, rows: [{id: "4", text: "demo-user-02 · 连接成功"}]});
});

it("无研判记录时最多展示三条，通用来源保留原摘要", () => {
  const detail = sample();
  detail.verdicts = [];
  detail.event.objectType = "release";
  const view = evidencePreview(detail);
  expect(view.total).toBe(4);
  expect(view.rows).toHaveLength(3);
  expect(view.rows[0]!.text).toContain("some-request-id");
  expect(view.rows[0]!.at).toBe(detail.event.observedAt);
});
