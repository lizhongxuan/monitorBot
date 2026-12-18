import { describe, expect, it } from "vitest";
import { BARE_REPLY, handoverSpec } from "./tasks.ts";
import { delegationAnswer } from "../routes/monitor/chat.ts";
import { mainInstruction } from "../routes/monitor/native-bots.ts";
import { redactSecrets, SECRET, SECRET_REFUSED } from "../routes/monitor/shared.ts";

describe("R9: a hand-over carries the conversation, not just the last line", () => {
  it("tells a bare agreement from a request of its own", () => {
    for (const s of ["可以", "好的", "好", "行", "嗯", "OK", "可以，开始吧", "那就这么办", "好的。", "按你说的办"]) expect(BARE_REPLY.test(s), s).toBe(true);
    for (const s of ["可以帮我写个记事本吗", "好的，改成 JSON", "帮我开发一个五子棋小游戏"]) expect(BARE_REPLY.test(s), s).toBe(false);
  });
  it("puts the recent turns, oldest first, after the line the user said; no history means the line alone", () => {
    expect(handoverSpec("帮我写记事本", [])).toBe("帮我写记事本");
    const spec = handoverSpec("可以", [{ said: "你好", answer: "你好！" }, { said: "我想要一个 markdown 记事本", answer: "要我现在做吗？" }], "小莫");
    expect(spec).toBe(["用户在主会话里最后说：「可以」", "", "之前的对话（从早到晚，用来弄清这句话要做什么）：",
      "用户：你好", "小莫：你好！", "用户：我想要一个 markdown 记事本", "小莫：要我现在做吗？", "用户：可以"].join("\n"));
    // X11 (E6, S5): a proposal ten turns back still goes along, even when every turn in between is long.
    const long = (i: number) => ({ said: `第${i}句` + "长".repeat(700), answer: `答${i}` + "长".repeat(700) });
    const proposal = { said: "订单导出要每天跑吗", answer: "我的提议：把导出改成每天一次。" };
    const ten = handoverSpec("就这么办", [long(100), long(0), proposal, ...Array.from({ length: 9 }, (_, i) => long(i + 1))]);
    expect(ten).toContain("我的提议：把导出改成每天一次。");
    // The oldest turn past the character budget is left out.
    expect(ten.includes("第100句")).toBe(false);
    expect(ten.split("\n").find(l => l.startsWith("用户：第3句"))!.length).toBeLessThanOrEqual(603);
    expect(ten.split("\n").find(l => l.startsWith("moni：答3"))!.length).toBeLessThanOrEqual(605);
    // Short turns: at most HANDOVER_TURNS of them.
    const many = handoverSpec("可以", Array.from({ length: 25 }, (_, i) => ({ said: `第${i}句`, answer: null })));
    expect(many).not.toContain("第4句");
    expect(many).toContain("第5句");
    expect(many).toContain("第24句");
  });
  it("the main Bot's prompt says how to talk to the owner (X27, G1/G9: no 子 Bot, 子会话 or task numbers)", () => {
    const text = mainInstruction("monitorbot-x");
    expect(text).toContain("不提子 Bot、助手名、子会话、任务编号");
    expect(text).toContain("之后不报进度");
    // K4: a failing tool is said as such, with the task list as the way to look, never a progress from memory.
    expect(text).toContain("现在查不到（工具没连上），点任务列表里那一件看");
    // Fix round 2 (D14, F3, F5): no second dispatch of the same thing; 刚才那个 = the newest hand-over; only the named task is touched.
    expect(text).toContain("交办前先用 task_progress 看是不是已经在做同一件事");
    expect(text).toContain("按 task_progress 里的交办时间找");
    // F4 (fix round 2): 「那个导出」matching two tasks must ask which, not pick the newest.
    expect(text).toContain("对上两件以上就先问是哪一件");
    expect(text).toContain("暂停、继续、修改、取消只动主人说的那一件；看不出是哪件就先问他，什么都不动");
    // Fix round 2 (D3, F5, K4 recital): ask one short question when unclear; one line on a tool failure, no memory list.
    expect(text).toContain("只问一句「你说的是哪件？」");
    expect(text).toContain("不要把所有任务列一遍");
    expect(text).toContain("不要再按记忆补一份进度清单");
  });
  it("D6 (fix round 2): a password written without a colon is caught and masked; words about passwords are not", () => {
    for (const s of ["用这个密码 abc123 登录服务器帮我部署", "密码是123456", "password hunter22", "我的 API key 是 sk-abcdefghijklmnop1234", "密码：x1"])
      expect(SECRET.test(s), s).toBe(true);
    for (const s of ["我忘了密码", "帮我改一下登录密码的提示文案", "密码强度要 8 位以上", "每个任务 token 预算 2000", "maxTokens 2000", "api key 在设置里填"])
      expect(SECRET.test(s), s).toBe(false);
    expect(redactSecrets("用这个密码 abc123 登录")).toBe("用这个密码 *** 登录");
    expect(redactSecrets("密码：abc123")).toBe("密码：***");
    expect(SECRET_REFUSED).toContain("要登录或填 Key 的那一步，我会让你自己来");
  });
  it("the main session's reply does not call the task 可以 while its brief is being written", () => {
    // Test cases G1/G9: what moni will do, never the task number, 子会话 or 子 Bot.
    expect(delegationAnswer([{ receipt: "T-000001", title: "正在整理任务说明" }])).toBe("好，我先把要做的事理清楚，做好告诉你。");
    // A title that starts with its own verb is not doubled (fix round 2: 「我来做「做一个五子棋…」」).
    expect(delegationAnswer([{ receipt: "T-000002", title: "写记事本" }])).toBe("好，我来写记事本，做好告诉你。");
    expect(delegationAnswer([{ receipt: "T-000003", title: "做一个五子棋小游戏，网页版" }])).toBe("好，我来做一个五子棋小游戏，网页版，做好告诉你。");
    expect(delegationAnswer([{ receipt: "T-000004", title: "网页版五子棋" }])).toBe("好，我来做「网页版五子棋」，做好告诉你。");
  });
});
