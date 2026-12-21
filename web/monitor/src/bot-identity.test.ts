import { describe, expect, it } from "vitest";
import { botDocuments, readIdentity, identityBody } from "./bot-identity";
describe("identity editor", () => {
  it("round trips the profile as one user style, without a second copy of the bot name", () => {
    const identity = { role: "个人助理", tone: "直接", signature: "🌿", style: "先说结论。\n再说依据。" };
    expect(readIdentity(identityBody(identity))).toEqual(identity);
    expect(identityBody({ ...identity, style: "" })).not.toContain("moni");
  });
  it("leaves old free-form settings and unfamiliar Markdown untouched", () => {
    for (const text of ["", "简短自然", "- 角色 · 我是用户", "# IDENTITY.md\n- Other\n\n不要改写"]) {
      expect(readIdentity(text).style).toBe(text);
      expect(identityBody(readIdentity(text))).toBe(text);
    }
  });
});

it("splits only the former editor's exact format once, retaining the independent documents", () => {
  const voice = identityBody({role:"编辑",tone:"温和",signature:"🌿",style:"保留格式。\n另起一行。"});
  expect(botDocuments({voice,identity:null})).toEqual({identity:"- 角色 · 编辑\n- 语气 · 温和\n- 签名 · 🌿",voice:"保留格式。\n另起一行。"});
  expect(botDocuments({voice,identity:""})).toEqual({voice,identity:""});
  expect(botDocuments({voice:"# IDENTITY.md\n自己写的内容",identity:null})).toEqual({voice:"# IDENTITY.md\n自己写的内容",identity:""});
});
