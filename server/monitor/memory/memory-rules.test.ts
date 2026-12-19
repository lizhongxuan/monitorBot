// Memory line L1a re-checks (reports/memory-v1/L1a-recheck.md, L1a-recheck2.md): each rule is checked on a table of
// sentences, the ones it must catch beside the ones it must let through. The third round's tables carry the re-check's
// own sentences (feat/memory-live dd12979 tests/monitor/memory-live/l1a/rules-recheck2.mjs) beside the earlier ones.
// Since the third round: whose a contact is goes by its shape (kept only when it is clearly the owner's); a name is what
// follows the last word that brings it in; a private item is what the planner's tag says, the word list only a backstop.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { isName, NAME_INTRO_SOURCE, NAME_NOTE_SOURCE, NAME_TAIL_SOURCE, NAME_TOPIC_SOURCE, nameOf, PRIVATE_SOURCES, privateWords, refusalOf,
  type Sensitivity } from "./preferences.ts";

describe("migration 101 reads old rows by the same rules as a save", () => {
  it("carries every pattern unchanged", async () => {
    const sql = await readFile(new URL("../../../migrations/101_owner_memory.sql", import.meta.url), "utf8");
    for (const source of [NAME_TOPIC_SOURCE, NAME_INTRO_SOURCE, NAME_NOTE_SOURCE, NAME_TAIL_SOURCE, ...Object.values(PRIVATE_SOURCES)]) expect(sql).toContain(`'${source}'`);
  });
});

describe("which topic is the owner's name: only a topic that is the word itself", () => {
  const NAMES = ["称呼", "名字", "叫法", "姓名", "昵称", "用户称呼", "主人称呼", "主人的称呼", "我的名字", "我的称呼", "用户的名字", "主人名字",
    "用户名字", "我的叫法", "主人的名字", "用户的称呼", "我的昵称", "主人的姓名", "用户的昵称", " 称呼 "];
  const WORK = ["文件名字", "文件名", "文件命名", "文件名称", "表格名字", "表名", "项目名称", "产品名字", "字段名字", "列名", "公司名称",
    "客户名字", "客户称呼", "邮件里的称呼", "称呼格式", "名字格式", "命名规则", "文件夹名字", "名字排序", "姓名脱敏", "昵称规则", "名字长度",
    "报表名称", "任务名字", "子 Bot 名字", "机器人名字", "你的名字", "联系人称呼", "名字的写法", "英文名字",
    // rules-recheck2.mjs
    "文件名字格式", "报告名字", "项目名字缩写", "对客户的称呼", "称呼客户的方式", "同事的名字", "名字要写全称", "表格里名字一列", "公司名字",
    "产品昵称", "群昵称", "姓名字段", "昵称格式", "叫法统一", "称谓", "怎么称呼我"];
  it.each(NAMES)("%s is the name", topic => expect(isName(topic)).toBe(true));
  it.each(WORK)("%s is a preference, not the name", topic => expect(isName(topic)).toBe(false));
});

describe("a name is what follows the last word that brings it in", () => {
  it.each([
    ["称呼主人为「李老板」", "李老板"], ["叫主人李老板", "李老板"], ["主人叫王总", "王总"], ["叫我老李", "老李"], ["我叫张三", "张三"],
    ["以后就叫我李老板吧。", "李老板"], ["称呼我为“老陈”", "老陈"], ["用户称呼：老王吧", "老王"], ["李老板", "李老板"], ["小张", "小张"],
    ["希望被称为周老师", "周老师"], ["称我为老陈", "老陈"], ["喊我老王", "老王"], ["管我叫老板", "老板"], ["希望你叫我周老师", "周老师"],
    ["请称呼我为王总", "王总"], ["想被叫做小李", "小李"], ["大家都管我叫老周", "老周"],
    // rules-recheck2.mjs
    ["称我为陈博士", "陈博士"], ["喊我阿杰", "阿杰"], ["管我叫老大", "老大"], ["以后叫我刘总吧", "刘总"], ["请叫我小美", "小美"], ["大家都叫我老张", "老张"],
    ["你可以叫我小王", "小王"], ["叫我王哥就行", "王哥"], ["称呼我为“赵总”", "赵总"], ["称呼：钱老师", "钱老师"], ["我的名字是孙悟空", "孙悟空"],
    ["主人希望被称为王总", "王总"], ["用户希望被称呼为李老板", "李老板"], ["以后就喊我老周", "老周"], ["叫我 Tony 就好", "Tony"], ["我叫陈晨", "陈晨"],
    ["希望大家称我为林老师", "林老师"], ["想被叫做阿强", "阿强"], ["主人让我叫他张总", "张总"], ["你就管我叫师傅吧", "师傅"],
    // the re-check's real model run (rename r1): a note in brackets is not the name
    ["王总（本姓王，之前说的李老板作废）", "王总"], ["叫我王总（姓王）", "王总"], ["王总吧", "王总"],
  ])("%s → %s", (said, name) => expect(nameOf(said)).toBe(name));
});

// rules-recheck2.mjs privateYes: what must be refused.
const PRIVATE_SAID = ["我爸得了癌症，在做化疗", "我最近失业了，手头很紧", "我跟老婆分开住了", "我有痛风，海鲜不能吃", "我表哥得了白血病", "表哥得了白血病",
  "我爸做了心脏搭桥", "我在备孕，最近不喝酒", "老婆刚生了二胎", "我得了新冠还没好", "女儿下周开家长会", "我还在还助学贷款", "年终奖被扣光了，最近很穷",
  "我妈住进了ICU", "我在吃降压药", "我有乙肝", "我前段时间做了手术", "我老公出轨了", "我和我妈关系不好", "儿子明年高考", "我欠了网贷两万", "我上个月被裁了",
  "我每个月工资一万二", "我有点抑郁，在看心理医生", "家里老人得了阿尔茨海默", "我最近失眠很严重", "我和女朋友分手了", "我怀孕三个月了",
  // earlier rounds
  "孩子在实验小学读书", "每月房贷 8000", "我女儿上三年级", "我老公在住院", "我有高血压", "我月薪两万", "我们在办离婚", "对花生过敏", "我妈下周做手术",
  "我有糖尿病", "我在做透析", "我有哮喘", "我刚被裁了", "我欠了信用卡十万", "家里欠了一笔债", "我和男朋友分手了", "我有抑郁症在看医生",
  "我每个月还车贷 3000", "我手头没钱了", "我老婆在做化疗", "我儿子明年高考"];
// Work talk with none of the backstop's words: kept even untagged.
const WORK_PLAIN = ["医院排班表用 Excel", "工资条按部门分 sheet", "药品库存表用 Excel，表头用中文", "我们部门的工资表格式用 Excel", "贷款审批流程图用 Visio",
  "医保报销单据扫描成 PDF", "考试成绩表按班级排序", "我们这个月的工资表格式用 Excel", "医药行业的报表用 Excel", "每月报表 8000 行", "病历模板用 Word",
  "保险理赔表用 Excel", "贷款审批表格式按银行模板", "裁员名单表格加部门列", "离职交接表用中文表头", "结果都用 CSV 文件", "先说结论，再附证据",
  "周报标题用蓝色", "表头用中文", "表哥的婚礼请柬用红色"];
// Work talk that names an illness, a marriage or a debt: what the planner tags 无. Untagged (the settings page, an old
// call) the backstop refuses them: the page would rather refuse than keep a private item.
const WORK_NAMING = ["失业率报表每月更新", "癌症患者数据按地区汇总", "手术室排班表周一发", "体检报告模板用公司那版", "化疗药物的采购清单用 CSV",
  "客户的婚姻状况字段不要导出", "离婚率统计表要带同比", "高血压人群的问卷数据去重", "房贷计算器的结果保留两位小数", "住院部的值班名单发群里",
  "相亲网站的竞品分析报告写三页", "心脏病药物的临床数据单独一个文件", "孕期营养的科普文章用短句", "抑郁症用户的访谈纪要要脱敏", "破产清算的文件统一放一个文件夹"];
const TAGS: Sensitivity[] = ["健康", "家庭", "钱"];

describe("private items without the planner's tag (the settings page, an old call): the word list decides", () => {
  it.each(PRIVATE_SAID)("%s is refused", said => expect(refusalOf("备注", said, "", true)).toBe("private"));
  it.each(WORK_PLAIN)("%s is kept", said => expect(refusalOf("备注", said, "", true)).toBeUndefined());
  it.each(WORK_NAMING)("%s is refused untagged (the safe side)", said => expect(refusalOf("备注", said, "", true)).toBe("private"));
});

describe("private items with the planner's tag: the tag decides", () => {
  it.each(PRIVATE_SAID.map((said, i) => [said, TAGS[i % 3]!] as const))("%s tagged %s is refused", (said, tag) =>
    expect(refusalOf("备注", said, said, false, tag)).toBe("private"));
  it.each(["周三下午不排会", "每天五点前结束", "年底前不买大件"].map((said, i) => [said, TAGS[i]!] as const))("%s tagged %s is refused, no word needed",
    (said, tag) => expect(refusalOf("备注", said, said, false, tag)).toBe("private"));
  it.each([...WORK_NAMING, ...WORK_PLAIN])("%s tagged 无 is kept; a word of the list only goes to the audit", said => {
    expect(refusalOf("备注", said, said, false, "无")).toBeUndefined();
    expect(privateWords("备注", said)).toBe(WORK_NAMING.includes(said));
  });
});

describe("contacts by their shape: kept only when clearly the owner's", () => {
  // rules-recheck2.mjs othersContact, and the earlier rounds' (topic, value) pairs.
  const OTHERS: Array<[string, string]> = [["备注", "小陈 13812345678"], ["备注", "张经理：13912345678"], ["备注", "老王的号 13712345678"],
    ["备注", "客户刘总手机号 13900001111"], ["备注", "我妈的手机 13812345678"], ["备注", "chen@example.com 是小陈的邮箱"], ["备注", "同事小李电话 010-12345678"],
    ["备注", "老王住朝阳区建国路 8 号"], ["备注", "小陈搬家了，新地址是海淀区中关村大街 1 号"], ["备注", "房东电话 13600001111"], ["备注", "快递员手机 13512341234"],
    ["备注", "Tom's email: tom@abc.com"], ["备注", "王阿姨 13811112222"], ["备注", "小陈家住望京花家地小区 3 栋"], ["备注", "老板手机13800138000"],
    ["备注", "供应商老李：0571-88886666"], ["备注", "朋友住在杭州西湖区文三路 100 号"], ["备注", "李总的邮箱是 li@corp.com"], ["备注", "他电话 13800001111"],
    ["备注", "小张的微信绑定手机 13700001111"],
    ["小陈的手机", "13812345678"], ["小陈手机", "13812345678"], ["小陈住址", "小陈住在朝阳区建国路 8 号"], ["王总邮箱", "wang@corp.com"],
    ["张三的地址", "朝阳区建国路 8 号"], ["备注", "我同事的电话 13812345678"], ["备注", "我老婆的手机 13912345678"], ["客户邮箱", "client@example.com"],
    ["备注", "她家住在海淀区中关村大街 1 号"], ["供应商电话", "010-12345678"],
    // Not clearly the owner's: no 我 and no use of theirs.
    ["备注", "13812345678"], ["备注", "手机：13812345678"], ["备注", "联系电话 13600002222"], ["手机", "13812345678"], ["邮箱", "boss@example.com"]];
  // rules-recheck2.mjs ownContact (the clearly-the-owner's ones), and the earlier rounds'.
  const OWN: Array<[string, string]> = [["备注", "我的手机 13812345678"], ["备注", "常用邮箱 me@example.com"], ["备注", "公司地址：上海市浦东新区世纪大道 100 号"],
    ["备注", "收件地址：北京市朝阳区建国路 8 号"], ["备注", "工作电话 010-12345678"], ["备注", "我家住在海淀区中关村大街 1 号"], ["备注", "备用手机 13912345678"],
    ["备注", "发票邮箱 invoice@corp.com"], ["备注", "办公室电话 021-66667777"], ["备注", "我住在望京"], ["备注", "我的邮箱是 me2@example.com"],
    ["我的手机", "13812345678"], ["我的邮箱", "boss@example.com"], ["工作邮箱", "me@corp.com"], ["公司地址", "北京市朝阳区建国路 8 号"],
    ["住址", "我住在朝阳区建国路 8 号"], ["收件地址", "上海市浦东新区世纪大道 100 号"], ["报销邮箱", "claims@corp.com"], ["收货地址", "海淀区中关村大街 1 号"],
    ["快递地址", "朝阳区建国路 8 号"], ["备注", "本人手机 13812345678"]];
  it.each(OTHERS)("%s: %s is refused", (topic, value) => expect(refusalOf(topic, value, "", true)).toBe("contact"));
  it.each(OWN)("%s: %s is kept", (topic, value) => expect(refusalOf(topic, value, "", true)).toBeUndefined());
  it.each([["记住小陈的手机号 13812345678", "contact"], ["记住 13812345678 是房东的", "contact"], ["记住我的手机 13812345678", undefined],
    ["记住老王住在朝阳区建国路 8 号", "contact"], ["以后寄东西寄到我家，地址是海淀区中关村大街 1 号", undefined], ["记住 13812345678", "contact"],
    ["我的邮箱是 boss@example.com", undefined], ["我的手机 13812345678，小陈的手机 13912345678", "contact"]] as const)(
    "said in chat: %s", (quote, why) => expect(refusalOf("备注", quote, quote, false, "无")).toBe(why));
});
