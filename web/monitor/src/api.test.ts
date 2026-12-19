import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MonitorApiError, MonitorConnectionError, monitorApi } from "./api";

const fetchMock = vi.fn<typeof fetch>();

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(async () => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
  await monitorApi.logout().catch(() => {});
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("personal-mode launch link", () => {
  it("claims ?launch= once, removes it from the address bar, and reports the page as able to write", async () => {
    const replaceState = vi.fn();
    vi.stubGlobal("window", { location: { href: "http://127.0.0.1:4170/?launch=tok123#chat", search: "?launch=tok123" },
      history: { state: null, replaceState } });
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ actor: { userId: "me" }, csrfToken: "c", confirmReady: false }))
      .mockResolvedValueOnce(jsonResponse({ confirmReady: true }));
    const session = await monitorApi.session();
    expect(session.confirmReady).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/#chat");
    expect(fetchMock.mock.calls[1]![0]).toBe("/api/monitor/session/claim");
    expect(JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body))).toEqual({ token: "tok123" });
  });

  it("a spent or wrong token leaves the page view-only", async () => {
    vi.stubGlobal("window", { location: { href: "http://127.0.0.1:4170/?launch=old", search: "?launch=old" },
      history: { state: null, replaceState: vi.fn() } });
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ actor: { userId: "me" }, csrfToken: "c", confirmReady: false }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: "LAUNCH_TOKEN_REJECTED", message: "x" } }, 403));
    expect((await monitorApi.session()).confirmReady).toBe(false);
  });
});

describe("monitorApi request layer", () => {
  it("uses same-origin credentials and adds JSON/CSRF headers to writes", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ csrfToken: "fixture-csrf" }))
      .mockResolvedValueOnce(jsonResponse({ id: "request-1" }, 201));

    await monitorApi.fixtureLogin("fixture-viewer");
    await monitorApi.createRequest({
      requestId: "request-1",
      title: "Synthetic monitoring request",
      description: "Synthetic test input",
      objectType: "release",
      scope: "fixture project",
      timeWindow: { from: "2026-12-12T00:00:00Z", to: "2026-12-13T00:00:00Z" },
    });

    const [path, init] = fetchMock.mock.calls[1]!;
    const options = init as RequestInit;
    const headers = new Headers(options.headers);
    expect(path).toBe("/api/monitor/requests");
    expect(options.credentials).toBe("same-origin");
    expect(headers.get("accept")).toBe("application/json");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-csrf-token")).toBe("fixture-csrf");
    expect(JSON.stringify(options.body)).not.toContain("apiKey");
  });

  it("submits Skill content and its stable reference through the normal capability API", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ csrfToken: "fixture-csrf" }))
      .mockResolvedValueOnce(jsonResponse({ id: "skill-capability-1", version: 1 }, 201));

    await monitorApi.fixtureLogin("fixture-admin");
    await monitorApi.createCapability({
      requestId: "skill-create-1",
      name: "Release risk review",
      domain: "delivery",
      objectType: "release",
      tags: [],
      scope: "current project",
      freshnessSeconds: 60,
      sourceType: "skill",
      sourceRef: "skill://release-risk-review",
      skillContent: "Use only approved checks and evidence.",
    });

    const [path, init] = fetchMock.mock.calls[1]!;
    expect(path).toBe("/api/monitor/capabilities");
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({
      sourceType: "skill",
      sourceRef: "skill://release-risk-review",
      skillContent: "Use only approved checks and evidence.",
    });
  });

  it("encodes capability directory filters as query parameters", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ items: [] }));

    await monitorApi.capabilities({
      domain: "sales / ops",
      objectType: "release",
      tag: "synthetic",
      status: "AVAILABLE",
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/monitor/capabilities?domain=sales+%2F+ops&objectType=release&tag=synthetic&status=AVAILABLE",
    );
  });

  it("requests a version-specific rule preview using an encoded rule id", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ruleId: "rule/id", ruleVersion: 2, sideEffects: false }));

    await monitorApi.previewRule("rule/id", 2);

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/monitor/rules/rule%2Fid/preview?version=2");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "same-origin" });
  });

  it("surfaces caller cancellation without replacing it with a network error", async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_input, init) => new Promise<Response>((_resolve, reject) => {
      receivedSignal = init?.signal ?? undefined;
      const abort = () => reject(receivedSignal?.reason);
      if (receivedSignal?.aborted) abort();
      else receivedSignal?.addEventListener("abort", abort, { once: true });
    }));

    const pending = monitorApi.events({ signal: controller.signal, timeoutMs: 5_000 });
    controller.abort(new DOMException("cancelled by caller", "AbortError"));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(receivedSignal).not.toBe(controller.signal);
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("maps its own timeout to an actionable API error", async () => {
    fetchMock.mockImplementation((_input, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => reject(signal?.reason);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    }));

    await expect(monitorApi.events({ timeoutMs: 20 })).rejects.toMatchObject({
      name: "MonitorApiError",
      status: 408,
      message: "请求超时，请稍后重试。",
    });
  });

  it("turns network failure into a safe message", async () => {
    fetchMock.mockRejectedValueOnce(new Error("secret transport detail"));

    const error = await monitorApi.events().catch((value: unknown) => value);
    expect(error).toBeInstanceOf(MonitorConnectionError);
    expect((error as Error).message).toContain("连不上这台电脑上的 MonitorBot");
    expect((error as Error).message).not.toContain("secret transport detail");
  });

  it("explains old query-only rejections without advertising a monitoring-only chat", async () => {
    const message = "当前只能查询本项目的告警、任务或运行中的监控。普通消息请等待原任务完成或新建对话。";
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message } }, { status: 409 }));
    await expect(monitorApi.events()).rejects.toMatchObject({
      status: 409, message: "这条消息没发出。请刷新页面后重新发送。",
    });
  });

  it("hides non-JSON server details for 5xx responses", async () => {
    fetchMock.mockResolvedValueOnce(new Response("private stack trace", { status: 503 }));

    const error = await monitorApi.events().catch((value: unknown) => value);
    expect(error).toMatchObject({
      name: "MonitorApiError",
      status: 503,
      message: "服务暂时不可用，请稍后重试。",
    });
    expect((error as Error).message).not.toContain("private stack trace");
  });

  it("maps malformed successful JSON to a contract error", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<html>invalid</html>", { status: 200 }));

    await expect(monitorApi.events()).rejects.toThrow("服务返回的数据格式不正确");
  });

  it("drops the CSRF token after an authentication failure", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ csrfToken: "stale-csrf" }))
      .mockResolvedValueOnce(new Response("not signed in", { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ error: "unauthorized" }, 401));

    await monitorApi.fixtureLogin("fixture-viewer");
    await expect(monitorApi.events()).rejects.toBeInstanceOf(MonitorApiError);
    await expect(monitorApi.createRequest({
      requestId: "request-after-401",
      title: "Synthetic monitoring request",
      description: "Synthetic test input",
      objectType: "release",
      scope: "fixture project",
      timeWindow: { from: "2026-12-12T00:00:00Z", to: "2026-12-13T00:00:00Z" },
    })).rejects.toBeInstanceOf(MonitorApiError);

    const [, init] = fetchMock.mock.calls[2]!;
    expect(new Headers((init as RequestInit).headers).has("x-csrf-token")).toBe(false);
  });
});
