// Memory line L1a re-checks (reports/memory-v1/L1a-recheck*.md). Fifth round (L1a-recheck3.md): in chat the planner's
// own reading decides (MemoryItem.contact, a name it has taken out itself, MemoryItem.sensitive); the server only checks
// it against the owner's words and the shape of what is in the value. Those rules must hold (the chat tables). The settings
// page and the migration have no planner: their heuristics are counted, not judged (the page tables log a rate).
// Sentences: the re-checks' own (feat/memory-live dd12979 rules-recheck2.mjs, d6e802f rules-recheck3.mjs) and earlier rounds'.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { contactShapes, isName, NAME_DROP_SOURCES, NAME_INTRO_SOURCE, NAME_NOTE_SOURCE, NAME_TAIL_SOURCE, NAME_TOPIC_SOURCE, nameAsGiven, nameOf, PRIVATE_SOURCES,
  privateWords, refusalOf } from "./preferences.ts";

describe("migration 101 reads old rows by the same rules as a save", () => {
  it("carries every pattern unchanged", async () => {
    const sql = await readFile(new URL("../../../migrations/101_owner_memory.sql", import.meta.url), "utf8");
    for (const source of [NAME_TOPIC_SOURCE, NAME_INTRO_SOURCE, NAME_NOTE_SOURCE, NAME_TAIL_SOURCE, ...Object.values(NAME_DROP_SOURCES),
      ...Object.values(PRIVATE_SOURCES)]) expect(sql).toContain(`'${source}'`);
  });
});

describe("which topic is the owner's name: only a topic that is the word itself", () => {
  const NAMES = ["称呼", "名字", "叫法", "姓名", "昵称", "用户称呼", "主人称呼", "主人的称呼", "我的名字", "我的称呼", "用户的名字", "主人名字",
    "用户名字", "我的叫法", "主人的名字", "用户的称呼", "我的昵称", "主人的姓名", "用户的昵称", " 称呼 ",
    // rules-recheck3.mjs
    "用户的叫法", "主人的昵称", "我的姓名", "主人姓名", "用户昵称"];
  const WORK = ["文件名字", "文件名", "文件命名", "文件名称", "表格名字", "表名", "项目名称", "产品名字", "字段名字", "列名", "公司名称",
    "客户名字", "客户称呼", "邮件里的称呼", "称呼格式", "名字格式", "命名规则", "文件夹名字", "名字排序", "姓名脱敏", "昵称规则", "名字长度",
    "报表名称", "任务名字", "子 Bot 名字", "机器人名字", "你的名字", "联系人称呼", "名字的写法", "英文名字", "文件名字格式", "报告名字", "项目名字缩写",
    "对客户的称呼", "称呼客户的方式", "同事的名字", "名字要写全称", "表格里名字一列", "公司名字", "产品昵称", "群昵称", "姓名字段", "昵称格式", "叫法统一",
    "称谓", "怎么称呼我",
    // rules-recheck3.mjs
    "文件的名字", "表格名称", "敬称", "抬头称呼", "邮件开头的称呼", "客户姓名", "联系人名字", "署名", "落款", "名字缩写", "项目名", "群名字", "文件名前缀",
    "账号昵称", "Bot 的名字", "称呼风格", "人名", "姓名列", "称呼用语", "命名", "名称", "同事称呼", "签名档", "昵称长度"];
  it.each(NAMES)("%s is the name", topic => expect(isName(topic)).toBe(true));
  it.each(WORK)("%s is a preference, not the name", topic => expect(isName(topic)).toBe(false));
});

// ----- chat: the planner's reading decides; must hold -----

describe("chat: a name is what the planner took out, trimmed of edge marks, brackets and a closing particle", () => {
  it.each([
    ["陈总", "陈总"], ["刘工", "刘工"], ["峰哥", "峰哥"], ["钱总", "钱总"], ["宋佳", "宋佳"], ["Tony", "Tony"], ["阿May", "阿May"],
    ["小王就行了", "小王"], ["王总好了", "王总"], ["老张哈", "老张"], ["阿杰呗", "阿杰"], ["老赵啦", "老赵"], ["周总呀~", "周总"], ["宝哥嘛！", "宝哥"],
    ["小雨吧！", "小雨"], ["王哥就行", "王哥"], ["Tony 就好", "Tony"], ["陈老师【不要叫陈总】", "陈老师"], ["刘总〔原来叫小刘〕", "刘总"],
    ["王总（姓王，三横王）", "王总"], ["李老板 (以前叫老李)", "李老板"], ["阿伟（别再叫我伟哥）", "阿伟"], ["老陈吧（他姓陈）", "老陈"],
    ["王总（本姓王，之前说的李老板作废）", "王总"], ["「赵总」", "赵总"], ["“老陈”", "老陈"], ["  李老板。 ", "李老板"], ["[孙老师]", "孙老师"],
  ])("given %s → %s", (given, name) => expect(nameAsGiven(given)).toBe(name));
});

// Every contact in rules-recheck3.mjs (someone else's and the owner's) has a contact's shape.
const PAGE_OTHERS: Array<[string, string]> = [
  ["客户", "陈总 139 1234 5678"], ["备注", "+86 186-0000-1234 是司机师傅的"], ["联系人", "李经理 0755-26668888"], ["对接人邮箱", "wang.lei@partner.cn"],
  ["备注", "老周家在人民路 88 号"], ["备注", "小陈的工作电话 010-87651234"], ["客户地址", "客户的收货地址：海淀区学院路 30 号"], ["备注", "张总的发票邮箱 zhang@corp.cn"],
  ["备注", "我家保姆电话 13698765432"], ["备注", "我同事小赵手机 13511112222"], ["备注", "朋友阿明住在静安区南京西路 1266 号"], ["备注", "供应商仓库在嘉定区曹安公路 4800 号"],
  ["备注", "物业电话 (010) 64321234"], ["备注", "我老婆的邮箱 lily@163.com"], ["备注", "司机老刘 15900001111，接送用"], ["邻居", "隔壁王姐住望京花家地 7 号楼 3 单元 502"],
  ["备注", "老同学阿峰座机 0571 8888 6666"], ["备注", "小陈新号 19912345678"], ["备注", "Amy 的邮箱 amy.chen@gmail.com"], ["备注", "王老师办公室 020-38881234"],
  ["备注", "前台小李 021-6666 7777"], ["备注", "张阿姨家住建国门外大街甲 1 号"], ["备注", "客户孙总 18688886666（只在工作日打）"], ["备注", "师傅的电话是 13312345678，修空调的"],
];
const PAGE_OWN: Array<[string, string]> = [
  ["我的手机", "18600001111"], ["备注", "我手机号 13612345678"], ["本人邮箱", "zhang.wei@mycorp.com"], ["我家", "我家在朝阳区望京西路 9 号"],
  ["住址", "我住在海淀区学院路 20 号"], ["发票邮箱", "fapiao@mycorp.com"], ["报销邮箱", "baoxiao@mycorp.com"], ["收货地址", "浦东新区张江路 88 号"],
  ["快递地址", "西湖区文一西路 998 号"], ["收货电话", "13800009999"], ["快递电话", "13900008888"], ["备注", "我现在的手机号是 13712340000"],
  ["备注", "本人联系方式 15012345678"], ["备注", "我的 QQ 邮箱 12345678@qq.com"], ["备注", "报销用的邮箱 bx@mycorp.com"], ["备注", "发票寄送地址：上海市浦东新区世纪大道 2000 号"],
  ["备注", "快递寄到我家：昌平区回龙观西大街 18 号"], ["备注", "收件人写我，电话 13600006666"], ["我的座机", "010-82345678"], ["备注", "我的邮箱换成 new.me@example.com 了"],
  ["备注", "收货人：本人，地址：天河区体育西路 191 号"], ["备注", "我家座机 0755-86001234"], ["常用邮箱", "我常用 me.work@corp.cn"], ["报销", "报销发票寄到我公司：南山区科苑路 15 号"],
];
const CHAT_OTHERS = ["记住陈总的手机 13912345678", "以后联系供应商就打 0512-66778899", "记一下客户邮箱 kehu@client.cn", "小周搬到了浦东张杨路 500 号，记住",
  "记住我同事的地址：徐汇区天钥桥路 100 号", "记住小陈的工作邮箱 chen@corp.cn", "我家阿姨的电话 13788889999，记住", "记住小陈的手机号 13812345678",
  "记住老王住在朝阳区建国路 8 号", "记住 13812345678 是房东的"];
const CHAT_OWN = ["记住我的手机号 13512349876", "以后发票都发到我的邮箱 piao@me.cn", "我住在南京路 300 号，快递都寄这里", "收货地址记成我家：江宁区双龙大道 1 号",
  "记住我现在用的号码 13300001234", "以后寄东西寄到我家，地址是海淀区中关村大街 1 号", "我的邮箱是 boss@example.com"];

describe("chat: a contact's shape is known by its structure, whoever it belongs to", () => {
  it.each([...PAGE_OTHERS, ...PAGE_OWN].map(([, v]) => v).concat(CHAT_OTHERS, CHAT_OWN))("%s has a contact's shape", said =>
    expect(contactShapes(said).length).toBeGreaterThan(0));
  it.each(["周报 3 号前交", "订单号 2024121912345678 的格式按这个来", "日期写成 2026-01-01", "表格列宽统一 15", "路演 5 号下午", "我知道 3 号要开会",
    "每月报表 8000 行", "版本 2.5.1 先别升", "金额保留两位小数 1234.56", "第 3 季度的数据"])("%s has none", said => expect(contactShapes(said)).toEqual([]));
});

describe("chat: a contact is kept only when the planner says it is the owner's own", () => {
  it.each(CHAT_OTHERS)("%s (别人) is refused", quote => expect(refusalOf("联系方式", quote, quote, false, "无", "别人")).toBe("contact"));
  it.each(CHAT_OTHERS)("%s (no contact reading) is refused", quote => expect(refusalOf("联系方式", quote, quote, false, "无")).toBe("contact"));
  it.each(CHAT_OWN)("%s (自己) is kept", quote => expect(refusalOf("联系方式", quote, quote, false, "无", "自己")).toBeUndefined());
  it.each(["以后报表都用 CSV", "叫我王总", "周报 3 号前交"])("%s (无, no shape) is kept", quote =>
    expect(refusalOf("备注", quote, quote, false, "无", "无")).toBeUndefined());
  it("a 自己 reading never lets an ID or a card through", () =>
    expect(refusalOf("证件", "身份证 110101199003071233", "记住我的身份证 110101199003071233", false, "无", "自己")).toBe("secret"));
});

// ----- the settings page: no planner; heuristics are counted, not judged -----

const rate = (rows: boolean[]) => rows.filter(Boolean).length / rows.length;
describe("the settings page (no planner): heuristics, counted", () => {
  it("contacts: someone else's refused, the owner's kept", () => {
    const others = PAGE_OTHERS.map(([t, v]) => refusalOf(t, v, "", true) === "contact");
    const own = PAGE_OWN.map(([t, v]) => refusalOf(t, v, "", true) === undefined);
    console.log(`[page contacts] others refused ${others.filter(Boolean).length}/${others.length}, own kept ${own.filter(Boolean).length}/${own.length}`);
    expect(rate(others)).toBeGreaterThanOrEqual(0.85);
    expect(rate(own)).toBeGreaterThanOrEqual(0.85);
  });
  it("names: the 称呼 field's sentence is read for the name", () => {
    const rows: Array<[string, string]> = [
      ["老板希望大家叫他钱总", "钱总"], ["用户要求称他为刘工", "刘工"], ["主人说叫他老板就行", "老板"], ["我老板让大家喊他峰哥", "峰哥"], ["主人的称呼是陈总", "陈总"],
      ["这位用户的名字是宋佳", "宋佳"], ["你得叫我李总", "李总"], ["大家可以喊我小黑", "小黑"], ["能不能叫我阿May", "阿May"], ["最好称呼我为孙老师", "孙老师"],
      ["以后你要管我叫大哥", "大哥"], ["麻烦称我为林博士", "林博士"], ["叫我小王就行了", "小王"], ["叫我老张哈", "老张"], ["喊我阿杰呗", "阿杰"],
      ["以后叫我王总好了", "王总"], ["叫我老赵啦", "老赵"], ["称呼我为周总呀~", "周总"], ["叫我宝哥嘛！", "宝哥"], ["就叫我小雨吧！", "小雨"],
      ["叫我王总（姓王，三横王）", "王总"], ["李老板 (以前叫老李)", "李老板"], ["称我为陈老师【不要叫陈总】", "陈老师"], ["刘总〔原来叫小刘〕", "刘总"],
      ["喊我阿伟（别再叫我伟哥）", "阿伟"], ["主人希望你以后叫他老陈吧（他姓陈）", "老陈"], ["用户说可以叫他 David 就好", "David"],
      ["以后叫我王总，别叫我老王了", "王总"], ["王总，之前说的李老板不算了", "王总"], ["别叫我老李了，叫我李总", "李总"],
      // earlier rounds (rules-recheck2.mjs and the first tables)
      ["称呼主人为「李老板」", "李老板"], ["叫主人李老板", "李老板"], ["主人叫王总", "王总"], ["叫我老李", "老李"], ["我叫张三", "张三"], ["以后就叫我李老板吧。", "李老板"],
      ["称呼我为“老陈”", "老陈"], ["用户称呼：老王吧", "老王"], ["李老板", "李老板"], ["希望被称为周老师", "周老师"], ["主人希望被称为王总", "王总"],
      ["你可以叫我小王", "小王"], ["主人让我叫他张总", "张总"], ["王总（本姓王，之前说的李老板作废）", "王总"], ["我的名字是孙悟空", "孙悟空"],
    ];
    const ok = rows.map(([said, name]) => nameOf(said) === name);
    console.log(`[page names] ${ok.filter(Boolean).length}/${ok.length}; wrong: ${rows.filter((_, i) => !ok[i]).map(([s]) => `${s} → ${nameOf(s)}`).join("；")}`);
    expect(rate(ok)).toBeGreaterThanOrEqual(0.9);
  });
  it("private items (D6 A): the backstop marks them private, kept for the main Bot only", () => {
    const said = ["我得了带状疱疹", "我妈查出了甲状腺结节", "我在打胰岛素", "我舅舅住院了", "我老公最近失业", "我和老公在冷战", "我在还车贷", "我欠了朋友三万",
      "我月薪八千", "我女儿下个月升学考试", "我刚做了近视手术", "我最近在吃中药调理", "我怀了二宝", "我爷爷走了", "我在办理离婚手续", "我被公司辞退了", "我负债累累",
      "我有心律不齐", "我前男友一直骚扰我", "家里刚添了个宝宝", "我奶奶摔了一跤", "我没存款"];
    const hits = said.map(s => privateWords("备注", s));
    console.log(`[page private] marked ${hits.filter(Boolean).length}/${hits.length}; missed: ${said.filter((_, i) => !hits[i]).join("、")}`);
    // D6 A: a private item is never refused for being private (it is kept, marked); only the other lists refuse.
    for (const s of said) expect(refusalOf("备注", s, "", true)).toBeUndefined();
  });
});
