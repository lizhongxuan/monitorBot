import { taskGoal, taskInstruction } from "./task-handoff.ts";
import { describe, expect, it } from "vitest";
import { BARE_REPLY, handoverSpec, ITEM_NUMBER, revisedSpec, TABLE_BACK } from "./tasks.ts";
import { selectionForTask, UNREAD_RULE } from "./managed-bots/selection-input.ts";
import { handoverPieces } from "./provenance.ts";
import { delegationAnswer } from "../routes/monitor/chat.ts";
import { mainInstruction } from "../routes/monitor/native-bots.ts";
import { redactSecrets, SECRET, SECRET_REFUSED } from "../routes/monitor/shared.ts";

describe("R9: a hand-over carries the conversation, not just the last line", () => {
  it("shows a useful goal after a short choice and preserves all later edits", () => {
    const title = "随机生成一张图片";
    for (const said of ["随机","随便吧","你来选","都行","第二个","可以"]) {
      const request = revisedSpec(said,2,"加一只小猫");
      expect(taskGoal(title,request)).toBe(revisedSpec(title,2,"加一只小猫"));
    }
    expect(taskGoal(title,"随机生成两张海报，竖版")).toBe("随机生成两张海报，竖版");
  });
  it("separates legacy planning context from the request and later edits", () => {
    const words = "引用「示例」\n写入表格";
    const full = handoverSpec(words, [{ said: "别的任务", answer: "无关背景".repeat(300) }]);
    expect(taskInstruction(full)).toBe(words);
    expect(taskInstruction(full.slice(0, 400))).toBe(words);
    expect(taskInstruction(revisedSpec(full, 2, "另加一列"))).toBe(revisedSpec(words, 2, "另加一列"));
    expect(taskInstruction("普通需求\n第二行")).toBe("普通需求\n第二行");
  });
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
    // R3 P1-3 (design P0-02): a turn that already became a task goes along as one line naming it, never its words
    // (its table rows, paths, counts or grants); a turn that did not (X10's 「它」) still goes along as said.
    const handed = handoverSpec("按同样的规则处理这张", [
      { said: "按客户分组…\n客户|行标\n甲|LA1\n存到 ~/work/a.json，返工 2 次", answer: "已接下「按客户分组」，做好后告诉你。",
        handed: [{ receipt: "T-000001", title: "按客户分组" }] },
      { said: "帮我同时做两件事：1) 甲表 2) 乙表", answer: "已接下。", handed: [{ receipt: "T-000002", title: "甲表" }, { receipt: "T-000003", title: "乙表" }] },
      { said: "订单表在 ~/work/orders.xlsx，先别动", answer: "好，记下了。" }], "小莫");
    expect(handed.split("\n").slice(3)).toEqual(["（T-000001「按客户分组」已交办）", "（T-000002「甲表」、T-000003「乙表」已交办）",
      "用户：订单表在 ~/work/orders.xlsx，先别动", "小莫：好，记下了。", "用户：按同样的规则处理这张"]);
    for (const leaked of ["LA1", "~/work/a.json", "返工 2 次", "已接下"]) expect(handed).not.toContain(leaked);
    // A title written from words with a password in them is masked like any other line; and the line after an answer
    // that ends in 「密码」 is not read as a password (a bare "T-000005" there was, and the hand-over was refused).
    const secret = handoverSpec("导出", [{ said: "x", answer: null, handed: [{ receipt: "T-000004", title: "密码是123456" }] },
      { said: "我忘了", answer: "这句里有密码" }, { said: "y", answer: null, handed: [{ receipt: "T-000005", title: "写 hello.txt" }] }]);
    expect(SECRET.test(secret)).toBe(false);
    expect(secret).toContain("T-000004「（这句里有密码或密钥，已略去）」已交办");
    // R3 P2-5: the number of a list item, however the owner wrote it, is not the requirement; a number that is part of
    // it (1.5 万, -5 度, a.csv, 2026-12-03, 10:00) stays.
    const rule = "按客户分组，按更新时间取最新";
    for (const p of ["1) ", "1、", "（2）", "③", "10) ", "一、", "第一件：", "第二件，", "- ", "* ", "1：", "a) ", "#1 ", "#2：", "1. "])
      expect((p + rule).replace(ITEM_NUMBER, ""), p).toBe(rule);
    for (const s of ["1.5 万以上的", "-5 度以下", "a.csv 里的", "2026-12-03 的", "10:00 以后的", "一共三件", "第一季度的", "A>B 的"])
      expect(s.replace(ITEM_NUMBER, ""), s).toBe(s);
    // R3b P3-2: Roman numerals and lettered items too; a mark the words go straight on from is part of the words.
    for (const p of ["Ⅰ. ", "Ⅱ、", "(a) ", "（b）", "A. ", "B、", "a)", "1)"])
      expect((p + rule).replace(ITEM_NUMBER, ""), p).toBe(rule);
    for (const s of ["* 号开头的行留下", "#1 号客户先做", "a)b 两列都要", "A.csv 和 B.csv", "e.g. 按客户", "Ⅰ型客户"])
      expect(s.replace(ITEM_NUMBER, ""), s).toBe(s);
    // R3b N1 (probe Pb): new words that point back at a table a done task pasted bring its rows, only its rows.
    const table = ["客户|行标|序号|下单时间|更新时间", "甲|U1|12|2026-12-02T11:00Z|2026-12-03T02:00Z", "甲|U2|9||2026-12-03T10:00+08:00"];
    const pasted = { said: "按客户分组，按更新时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 result.json。\n" + table.join("\n"),
      answer: "已接下「客户最新记录筛选」，做好后告诉你。", id: "t1", handed: [{ receipt: "T-000001", title: "客户最新记录筛选" }] };
    const pb = "同一张表，改按下单时间取最新，时间相同时取序号最小，缺失单行核对，再做一份，输出行标到 result.json。";
    const back = handoverSpec(pb, [pasted, { said: "好的", answer: null }]);
    expect(back).toContain("（T-000001「客户最新记录筛选」已交办）\n" + TABLE_BACK + "\n" + table.join("\n"));
    expect(back).not.toContain("按更新时间取最新");
    expect(back).not.toContain("已接下");
    expect(selectionForTask(back)).toEqual({ unread: UNREAD_RULE });
    for (const w of ["这张表再按下单时间做一份", "上面那张表也这样做", "用刚才那张表", "同一份表，换个规则"])
      expect(handoverSpec(w, [pasted]), w).toContain(TABLE_BACK);
    // Without words pointing back, or with a table of its own, or when the table's turn became no task: nothing pulled.
    for (const w of ["再做一份，改按下单时间", "这件做完了吗", "同一张表：\n" + table.join("\n").replace(/U/g, "W")])
      expect(handoverSpec(w, [pasted]), w).not.toContain(TABLE_BACK);
    expect(handoverSpec(pb, [{ said: pasted.said, answer: pasted.answer, id: pasted.id }])).not.toContain(TABLE_BACK);
    // Its source: the owner's rows, from that turn, as this task's requirement.
    expect(handoverPieces("t2", pb, [pasted]).filter(p => p.id === "t1")).toEqual([{ kind: "chat_turn", id: "t1", speaker: "user", role: "requirement", body: table.join("\n") }]);
    expect(handoverPieces("t2", "再做一份", [pasted]).filter(p => p.id === "t1")).toEqual([]);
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
    // Exercise the actual resolution invariants in tasks.test.ts. No canned user
    // utterance or exact clarification wording is part of the Bot contract.
    // Memory line L3 (docs/moni提示词-终版.md §6.3): K4's line is folded into the progress line, said only when asked.
    expect(text).toMatch(/不凭记忆.*他问做到哪才说.*任务列表.*查不到就说查不到/);
    expect(text).toMatch(/task_progress.*避免重复/);
    expect(text).toMatch(/唯一.*暂停、继续、修改或取消.*歧义.*保留所有任务现状/);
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
