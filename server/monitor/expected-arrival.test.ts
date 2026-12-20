import { describe, expect, it } from "vitest";
import { expectedArrival, inspectArrival } from "./expected-arrival.ts";
import { readSource, validateManifest, type Manifest, type PluginFetch } from "./plugins.ts";

describe("到期未见必须有覆盖约定时点的查全凭据", () => {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 21, 7, m));
  const input = {
    objectRef: "PO-9",
    dueAt: "2026-12-21T15:00:00+08:00",
    graceSeconds: 300,
    stopAt: "2026-12-21T16:00:00+08:00",
  };
  const plan = expectedArrival(input)!;
  const read = (minute: number, arrival?: number | null) => ({
    startedAt: at(minute),
    asOf: at(minute),
    complete: true,
    pages: 2,
    error: null,
    records:
      arrival === undefined
        ? []
        : [
            {
              sourceEventId: "a",
              objectRef: "PO-9",
              objectType: "order",
              payload: {},
              happenedAt: arrival === null ? null : at(arrival).toISOString(),
            },
          ],
  });

  it("15:00 不提醒，15:03 不算迟到，15:08 已补齐，15:15 仍未见才报缺", () => {
    expect(inspectArrival(plan, read(0))).toBe("WAITING");
    expect(inspectArrival(plan, read(15, 3))).toBe("ON_TIME");
    expect(inspectArrival(plan, read(15, 5))).toBe("ON_TIME");
    expect(inspectArrival(plan, read(15, 8))).toBe("LATE");
    expect(inspectArrival(plan, read(15, null))).toBe("PRESENT");
    expect(inspectArrival(plan, read(15))).toBe("MISSING");
  });

  it("不能以旧快照、缺页、无时间、矛盾时间或超期补查判未收到", () => {
    for (const patch of [{ asOf: at(4) }, { complete: false }, { asOf: null }, read(15, 16)])
      expect(inspectArrival(plan, { ...read(15), ...patch })).toBe("UNKNOWN");
    expect(inspectArrival(plan, read(60))).toBe("EXPIRED");
    expect(expectedArrival({ ...input, dueAt: "2026-12-21T15:00:00" })).toBeNull();
    expect(expectedArrival({ ...input, dueAt: "2026-02-31T15:00:00+08:00" })).toBeNull();
    expect(expectedArrival({ ...input, graceSeconds: 3600 })).toBeNull();
    expect(expectedArrival({ ...input, calendar: "工作日" })).toBeNull();
    const midnight = expectedArrival({ ...input, dueAt: "2026-12-20T22:58:00-08:00" });
    expect(midnight?.deadline.toISOString()).toBe(at(3).toISOString());
  });
  it("另一页超时不抹去本页有效凭证，重复或矛盾凭证不能定到达时间", () => {
    const partial = { ...read(15, 3), complete: false };
    expect(inspectArrival(plan, partial)).toBe("ON_TIME");
    expect(inspectArrival(plan, { ...partial, records: [...partial.records, ...read(15, 8).records] })).toBe("UNKNOWN");
  });
});

describe("只沿获准地址和参数翻页", () => {
  const source: Manifest = {
    id: "orders",
    kind: "source",
    adapter: "http_poll",
    version: 1,
    name: "订单",
    provides: {
      objects: ["order"],
      fields: ["id"],
      records: "items",
      idField: "id",
      freshnessSeconds: 300,
      asOfField: "snapshot",
      pagination: { cursorParam: "offset", nextField: "next" },
    },
    needs: [],
    endpoints: [{ method: "GET", url: "https://example.invalid/orders?region=west" }],
  };
  const snapshot = new Date().toISOString();
  const first = { items: [{ id: "A" }], snapshot, next: "a+1", total: 2 };
  const second = { items: [{ id: "B" }], snapshot, next: null, total: 2 };
  const read = async (entries: unknown[]) => {
    const urls: string[] = [];
    const fetch: PluginFetch = async (url, init) => {
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("error");
      const page = entries[urls.length];
      urls.push(url);
      if (!page) throw new Error("timeout");
      return { status: 200, text: async () => JSON.stringify(page) };
    };
    return { result: await readSource(source, {}, fetch, 1000), urls };
  };
  it("读取全部页，保留原范围和源端时间", async () => {
    expect(validateManifest(source).ok).toBe(true);
    const { result, urls } = await read([first, second]);
    expect(result).toMatchObject({
      ok: true,
      count: 2,
      pages: 2,
      incomplete: "",
      observedAt: snapshot,
      sample: [{ id: "A" }, { id: "B" }],
    });
    expect(urls).toEqual([source.endpoints[0]!.url, source.endpoints[0]!.url + "&offset=a%2B1"]);
  });
  it("下一页中断时保留已知事实，终止重复游标、矛盾快照、缺少结束标志和未授权下一跳", async () => {
    for (const page of [
      null,
      first,
      { ...second, snapshot: new Date(Date.now() - 2000).toISOString() },
      { ...second, next: undefined },
      { ...second, total: 3 },
    ]) {
      const { result, urls } = await read([first, page]);
      expect(result.incomplete).toBeTruthy();
      expect(result.sample[0]).toEqual({ id: "A" });
      expect(urls).toHaveLength(2);
    }
    const redirected = await read([{ ...first, next: "https://elsewhere.invalid/orders" }]);
    expect(redirected.urls).toHaveLength(1);
    expect(redirected.result.incomplete).toBeTruthy();
    expect(
      validateManifest({
        ...source,
        provides: { ...source.provides, pagination: { cursorParam: "region", nextField: "next" } },
      }).ok,
    ).toBe(false);
    expect((await read([{ ...first, snapshot: "2020-01-01T00:00:00Z" }])).result.ok).toBe(false);
  });

  it("流式响应按解压后的总字节数限额，超限立即关闭", async () => {
    let cancelled = false;
    const response = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2000001));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await readSource(
      source,
      {},
      async () => ({
        status: 200,
        body: response,
        text: async () => {
          throw Error("never buffer this response");
        },
      }),
      1000,
    );
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("响应过大") });
    expect(cancelled).toBe(true);
  });
});
