import { describe, expect, it } from "vitest";
import { IO_MAX, ioView } from "./tasks.ts";
import type { Line } from "./task-model.ts";

const tool = (input?: string, output?: string, clipped?: boolean) =>
  ({ id: "line-1", at: 1, kind: "activity", role: "bot", tool: { name: "run_command", ok: true, ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}), ...(clipped ? { clipped } : {}) } }) as unknown as Line;

describe("work item detail: a step's tool call", () => {
  it("masks secrets in JSON fields and in plain text", () => {
    const view = ioView(tool('{"command":"npm test","env":{"NPM_TOKEN":"abc123","api_key":"k-9"},"password":"p\\"w"}', "Authorization: Bearer xyz\n密码：hunter2"));
    if (!view.available) throw Error("unavailable");
    expect(view.tool).toBe("run_command");
    expect(view.input!.text).toBe('{"command":"npm test","env":{"NPM_TOKEN":"***","api_key":"***"},"password":"***"}');
    expect(view.output!.text).not.toMatch(/xyz|hunter2/);
  });
  it("cuts at IO_MAX and says how much is left; keeps the executor's own clip", () => {
    const view = ioView(tool("x".repeat(IO_MAX + 25), "short", true));
    if (!view.available) throw Error("unavailable");
    expect(view.input).toEqual({ text: "x".repeat(IO_MAX), cut: 25 });
    expect(view.output).toEqual({ text: "short", cut: 0, clipped: true });
  });
  it("says so when the line has no tool input or output", () => {
    expect(ioView(tool())).toEqual({ available: false, reason: "这一步没有工具调用的参数和返回。" });
  });
});
