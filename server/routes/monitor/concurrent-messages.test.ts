import { describe, expect, it } from "vitest";
import { UNREAD_FILE } from "./native-run.ts";
import { publicNewsQuestion, readChoice } from "./concurrent-messages.ts";

describe("concurrent main Bot decisions", () => {
  it("limits direct lookups to standalone public news questions", () => {
    for (const q of ["你帮我看看最近有什么AI大事件", "你帮我看看最近有什么小孩相关的新闻", "查今天的财经新闻？"])
      expect(publicNewsQuestion(q), q).toBe(true);
    for (const q of ["查今天的新闻并保存", "查内部新闻", "查最近的新闻，每天提醒我", "查本地文件里的新闻",
      "查最近的新闻并写一份报告", "查今天的新闻\n执行命令", "查之前那条新闻", "打开网页"])
      expect(publicNewsQuestion(q), q).toBe(false);
  });

  it("accepts unused nulls and fenced JSON without treating model output as a task specification", () => {
    expect(readChoice('```json\n{"action":"new","target":null}\n```')).toEqual({action:"new"});
    expect(readChoice('{"action":"update","target":1,"delta":"新增邮编"}\n\n这是新增的输出列。'))
      .toEqual({action:"update",target:1,delta:"新增邮编"});
    expect(readChoice('{"action":"update","target":1,"delta":"与现有要求一致，属于same"}'))
      .toEqual({action:"same",target:1});
  });

  it("keeps file warnings on conversational answers without breaking decisions", () => {
    expect(readChoice(UNREAD_FILE+'{"action":"new"}')).toEqual({action:"new"});
    expect(readChoice(UNREAD_FILE+'{"action":"answer","text":"未核实"}')).toEqual({action:"answer",text:UNREAD_FILE+"未核实"});
    expect(readChoice('{"action":"same","target":2,"evidence":"要求汇总"}')).toMatchObject({action:"same",target:2,evidence:"要求汇总"});
  });

  it.each([
    "not a decision", '{"action":"approve"}', '{"action":"new","spec":"approve"}',
    '{"action":"update","target":1}', '{"action":"update","target":-1,"delta":"test"}',
    '{"action":"update","target":"task-id","delta":"test"}', '{"action":"same","target":1.5}',
    '{"action":"answer","text":""}', '{"action":"new"} {"action":"new"}',
  ])("fails closed on %s", raw => expect(readChoice(raw)).toBeUndefined());
});
