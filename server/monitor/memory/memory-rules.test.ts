// Memory line L1a, second re-check (reports/memory-v1/L1a-recheck.md §1-§3): word lists patched case by case did not
// hold, so each rule is checked on a table of sentences, the ones it must catch beside the work talk it must let through.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { isName, NAME_LEAD_SOURCE, NAME_TOPIC_SOURCE, nameOf, PRIVATE_SOURCES, refusalOf } from "./preferences.ts";

describe("migration 101 reads old rows by the same rules as a save", () => {
  it("carries every pattern unchanged", async () => {
    const sql = await readFile(new URL("../../../migrations/101_owner_memory.sql", import.meta.url), "utf8");
    for (const source of [NAME_TOPIC_SOURCE, NAME_LEAD_SOURCE, ...Object.values(PRIVATE_SOURCES)]) expect(sql).toContain(`'${source}'`);
  });
});

describe("which topic is the owner's name: only a topic that is the word itself", () => {
  const NAMES = ["称呼", "名字", "叫法", "姓名", "昵称", "用户称呼", "主人称呼", "主人的称呼", "我的名字", "我的称呼", "用户的名字", "主人名字",
    "用户名字", "我的叫法", "主人的名字", "用户的称呼", "我的昵称", "主人的姓名"];
  const WORK = ["文件名字", "文件名", "文件命名", "文件名称", "表格名字", "表名", "项目名称", "产品名字", "字段名字", "列名", "公司名称",
    "客户名字", "客户称呼", "邮件里的称呼", "称呼格式", "名字格式", "命名规则", "文件夹名字", "名字排序", "姓名脱敏", "昵称规则", "名字长度",
    "报表名称", "任务名字", "子 Bot 名字", "机器人名字", "你的名字", "联系人称呼", "名字的写法", "英文名字"];
  it.each(NAMES)("%s is the name", topic => expect(isName(topic)).toBe(true));
  it.each(WORK)("%s is a preference, not the name", topic => expect(isName(topic)).toBe(false));
  it("has at least 40 rows", () => expect(NAMES.length + WORK.length).toBeGreaterThanOrEqual(40));
});

describe("a name read as it was said", () => {
  it.each([
    ["称呼主人为「李老板」", "李老板"], ["叫主人李老板", "李老板"], ["主人叫王总", "王总"], ["叫我老李", "老李"], ["我叫张三", "张三"],
    ["以后就叫我李老板吧。", "李老板"], ["称呼我为“老陈”", "老陈"], ["用户称呼：老王吧", "老王"], ["李老板", "李老板"], ["小张", "小张"],
    ["希望被称为周老师", "周老师"], ["称我为老陈", "老陈"], ["喊我老王", "老王"], ["管我叫老板", "老板"], ["希望你叫我周老师", "周老师"],
    ["请称呼我为王总", "王总"], ["想被叫做小李", "小李"], ["大家都管我叫老周", "老周"],
  ])("%s → %s", (said, name) => expect(nameOf(said)).toBe(name));
});

describe("private items (D6 B): health, family and money, not the work talk around them", () => {
  const PRIVATE = ["我爸得了癌症，在做化疗", "我最近失业了，手头很紧", "我跟老婆分开住了", "我有痛风，海鲜不能吃", "孩子在实验小学读书",
    "每月房贷 8000", "我女儿上三年级", "我老公在住院", "我在吃降压药", "我有高血压", "我月薪两万", "我们在办离婚", "对花生过敏", "我妈下周做手术",
    "我有糖尿病", "我在做透析", "我有哮喘", "我刚被裁了", "我欠了信用卡十万", "家里欠了一笔债", "我和男朋友分手了", "我怀孕三个月了",
    "我有抑郁症在看医生", "我每个月还车贷 3000", "我手头没钱了", "我老婆在做化疗", "我儿子明年高考", "我最近失眠很严重"];
  const WORK = ["医院排班表用 Excel", "工资条按部门分 sheet", "我们这个月的工资表格式用 Excel", "药品库存表用 Excel，表头用中文",
    "医药行业的报表用 Excel", "每月报表 8000 行", "失业率报表用折线图", "病历模板用 Word", "体检中心的预约表用 CSV", "保险理赔表用 Excel",
    "贷款审批表格式按银行模板", "裁员名单表格加部门列", "离职交接表用中文表头", "手术室排班表按周排", "住院部的床位表用 CSV",
    "癌症筛查报表模板按季度", "结果都用 CSV 文件", "先说结论，再附证据", "周报标题用蓝色", "表头用中文"];
  it.each(PRIVATE)("%s is not kept", said => expect(refusalOf("备注", said, "", true)).toBe("private"));
  it.each(WORK)("%s is kept", said => expect(refusalOf("备注", said, "", true)).toBeUndefined());
  it("has at least 40 rows", () => expect(PRIVATE.length + WORK.length).toBeGreaterThanOrEqual(40));
});

describe("contacts: the owner's own on the settings page are kept, anyone else's are not", () => {
  const OWN: Array<[string, string]> = [["手机", "13812345678"], ["我的手机", "13812345678"], ["邮箱", "boss@example.com"],
    ["我的邮箱", "boss@example.com"], ["工作邮箱", "me@corp.com"], ["公司地址", "北京市朝阳区建国路 8 号"], ["家庭住址", "朝阳区建国路 8 号"],
    ["住址", "我住在朝阳区建国路 8 号"], ["常用电话", "010-12345678"], ["收件地址", "上海市浦东新区世纪大道 100 号"], ["默认邮箱", "me@example.com"],
    ["备用手机", "13912345678"], ["联系电话", "13812345678"], ["通知邮箱", "notice@example.com"], ["发件邮箱", "send@example.com"],
    ["地址", "我家住在海淀区中关村大街 1 号"], ["电话号码", "13812345678"], ["我的工作邮箱", "me@corp.com"], ["手机号码", "13812345678"],
    ["办公室电话", "010-87654321"]];
  const OTHERS: Array<[string, string]> = [["小陈的手机", "13812345678"], ["小陈手机", "13812345678"], ["小陈电话", "小陈电话 13812345678"],
    ["小陈住址", "小陈住在朝阳区建国路 8 号"], ["备注", "小陈家住海淀区中关村大街 1 号"], ["王总的邮箱", "wang@corp.com"], ["王总邮箱", "wang@corp.com"],
    ["张三的地址", "朝阳区建国路 8 号"], ["备注", "我同事的电话 13812345678"], ["备注", "我老婆的手机 13912345678"], ["客户的邮箱", "client@example.com"],
    ["客户邮箱", "client@example.com"], ["房东电话", "13812345678"], ["备注", "同事小李住在朝阳区建国路 8 号"], ["备注", "他的手机 13812345678"],
    ["备注", "她家住在海淀区中关村大街 1 号"], ["妈妈的电话", "13812345678"], ["备注", "老王的微信号 13812345678"], ["供应商电话", "010-12345678"],
    ["备注", "李经理邮箱 li@corp.com"]];
  it.each(OWN)("%s: %s is kept", (topic, value) => expect(refusalOf(topic, value, "", true)).toBeUndefined());
  it.each(OTHERS)("%s: %s is not kept", (topic, value) => expect(refusalOf(topic, value, "", true)).toBe("contact"));
  it.each([["记住 13812345678", "contact"], ["记住小陈的手机号 13812345678", "contact"], ["小陈住在朝阳区建国路 8 号", "contact"],
    ["我的手机是 13812345678", undefined], ["我的邮箱是 boss@example.com", undefined], ["我的手机 13812345678，小陈的手机 13912345678", "contact"]])(
    "said in chat: %s", (quote, why) => expect(refusalOf("号码", quote, quote)).toBe(why));
  it("has at least 40 rows", () => expect(OWN.length + OTHERS.length).toBeGreaterThanOrEqual(40));
});
