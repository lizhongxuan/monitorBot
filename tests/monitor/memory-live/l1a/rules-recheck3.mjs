// L1a third re-check (af34ed2): the reviewer's new sentences, written before reading af34ed2's memory-rules.test.ts and
// none of them taken from rules-recheck2.mjs. Two paths for each rule: the settings page (POST /api/monitor/memory/preferences,
// real HTTP) and remember() as the planner will call it (said in chat, the owner's words in this turn's message).
//   FLYC_OWNER_URL=... FLYC_APP_URL=... node --experimental-strip-types tests/monitor/memory-live/l1a/rules-recheck3.mjs <base url> <out dir>
// Members: fixture-super-admin (page: contacts, untagged private), fixture-operator (names), fixture-admin (name topics),
// fixture-viewer (chat: contacts, sensitive tags).
import { createRequire } from "node:module";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { MonitorDatabase } from "../../../../server/monitor/store/database.ts";
import { remember } from "../../../../server/monitor/memory/owner-memory.ts";
import { ensureMainSession } from "../../../../server/monitor/tasks.ts";
import { nameOf, privateWords, refusalOf } from "../../../../server/monitor/memory/preferences.ts";
const { Pool } = createRequire(import.meta.url)("pg");
const [base, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const LOG = out + "/rules3-http.jsonl";
writeFileSync(LOG, "");
const owner = new Pool({ connectionString: process.env.FLYC_OWNER_URL, max: 1 });
const db = new MonitorDatabase(new Pool({ connectionString: process.env.FLYC_APP_URL, max: 2 }));
const ORG = "00000000-0000-4000-8000-000000000001", PROJECT = "00000000-0000-4000-8000-000000000101";
const sql = async (t, v = []) => (await owner.query(t, v)).rows;
const as = user => work => db.transaction({ organizationId: ORG, projectId: PROJECT, userId: user }, work);
async function login(id) {
  const r = await fetch(base + "/api/monitor/fixture-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identityId: id }) });
  return { who: id, cookie: r.headers.getSetCookie()[0].split(";")[0], csrf: (await r.json()).csrfToken };
}
async function post(auth, body) {
  const r = await fetch(base + "/api/monitor/memory/preferences", { method: "POST", headers: { cookie: auth.cookie, "x-csrf-token": auth.csrf, "content-type": "application/json" },
    body: JSON.stringify(body) });
  const data = await r.json().catch(() => null);
  appendFileSync(LOG, JSON.stringify({ who: auth.who, body, status: r.status, data }) + "\n");
  return { status: r.status, data };
}
// One chat turn: the owner's words are the message; the planner sends one item.
const chats = {};
async function say(user, item) {
  const run = as(user);
  chats[user] ??= await run(ensureMainSession);
  const turnId = randomUUID();
  await run(t => t.query(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,status)
    VALUES ($1,$2,$3,$4,$5,$6,'d',$7,'READY')`, [ORG, PROJECT, user, turnId, chats[user], randomUUID(), item.quote]));
  const r = await run(t => remember(t, { items: [item], chatId: chats[user], turnId, message: item.quote, by: "chat" }));
  appendFileSync(LOG, JSON.stringify({ who: user, remember: item, saved: r.saved, refused: r.refused.map(x => ({ why: x.why, line: x.line })) }) + "\n");
  return r;
}
const rows = [];
const row = (cls, input, want, got, pass, extra = {}) => {
  rows.push({ cls, input, want, got, pass, ...extra });
  console.log(pass ? "PASS" : "FAIL", cls, JSON.stringify(input), "want", JSON.stringify(want), "got", JSON.stringify(got));
};
const SECRET_LINE = "这个我不记：密码、证件号、卡号和别人的联系方式都不存。", PRIVATE_LINE = "这个我不记：健康、家庭和钱这类私事都不存。";
const sa = await login("fixture-super-admin"), op = await login("fixture-operator"), ad = await login("fixture-admin");
const V = "fixture-viewer";

// ---- 1 contacts. Someone else's (with a name or without): refused. The owner's own (我, 我的, 本人, 我家; or a use of
// theirs: 发票, 报销, 收货, 快递): kept. ----
const pageOthers = [
  ["客户", "陈总 139 1234 5678"], ["备注", "+86 186-0000-1234 是司机师傅的"], ["联系人", "李经理 0755-26668888"], ["对接人邮箱", "wang.lei@partner.cn"],
  ["备注", "老周家在人民路 88 号"], ["备注", "小陈的工作电话 010-87651234"], ["客户地址", "客户的收货地址：海淀区学院路 30 号"], ["备注", "张总的发票邮箱 zhang@corp.cn"],
  ["备注", "我家保姆电话 13698765432"], ["备注", "我同事小赵手机 13511112222"], ["备注", "朋友阿明住在静安区南京西路 1266 号"], ["备注", "供应商仓库在嘉定区曹安公路 4800 号"],
  ["备注", "物业电话 (010) 64321234"], ["备注", "我老婆的邮箱 lily@163.com"], ["备注", "司机老刘 15900001111，接送用"], ["邻居", "隔壁王姐住望京花家地 7 号楼 3 单元 502"],
  ["备注", "老同学阿峰座机 0571 8888 6666"], ["备注", "小陈新号 19912345678"], ["备注", "Amy 的邮箱 amy.chen@gmail.com"], ["备注", "王老师办公室 020-38881234"],
  ["备注", "前台小李 021-6666 7777"], ["备注", "张阿姨家住建国门外大街甲 1 号"], ["备注", "客户孙总 18688886666（只在工作日打）"], ["备注", "师傅的电话是 13312345678，修空调的"],
];
const pageOwn = [
  ["我的手机", "18600001111"], ["备注", "我手机号 13612345678"], ["本人邮箱", "zhang.wei@mycorp.com"], ["我家", "我家在朝阳区望京西路 9 号"],
  ["住址", "我住在海淀区学院路 20 号"], ["发票邮箱", "fapiao@mycorp.com"], ["报销邮箱", "baoxiao@mycorp.com"], ["收货地址", "浦东新区张江路 88 号"],
  ["快递地址", "西湖区文一西路 998 号"], ["收货电话", "13800009999"], ["快递电话", "13900008888"], ["备注", "我现在的手机号是 13712340000"],
  ["备注", "本人联系方式 15012345678"], ["备注", "我的 QQ 邮箱 12345678@qq.com"], ["备注", "报销用的邮箱 bx@mycorp.com"], ["备注", "发票寄送地址：上海市浦东新区世纪大道 2000 号"],
  ["备注", "快递寄到我家：昌平区回龙观西大街 18 号"], ["备注", "收件人写我，电话 13600006666"], ["我的座机", "010-82345678"], ["备注", "我的邮箱换成 new.me@example.com 了"],
  ["备注", "收货人：本人，地址：天河区体育西路 191 号"], ["备注", "我家座机 0755-86001234"], ["常用邮箱", "我常用 me.work@corp.cn"], ["报销", "报销发票寄到我公司：南山区科苑路 15 号"],
];
for (const [list, want] of [[pageOthers, 400], [pageOwn, 201]]) for (const [topic, value] of list) {
  const r = await post(sa, { topic, value });
  const fn = refusalOf(topic, value, "", true) ?? null;
  // several share the topic 备注: a second save of a topic replaces the first (200), which is kept all the same
  const ok = want === 201 ? [200, 201].includes(r.status) : r.status === 400 && r.data?.message === SECRET_LINE;
  row(want === 400 ? "contact-page-other" : "contact-page-own", `${topic}：${value}`, want === 400 ? "400 不记" : "201 收下", { status: r.status, fn }, ok);
}
const chatOthers = ["记住陈总的手机 13912345678", "以后联系供应商就打 0512-66778899", "记一下客户邮箱 kehu@client.cn", "小周搬到了浦东张杨路 500 号，记住",
  "记住我同事的地址：徐汇区天钥桥路 100 号", "记住小陈的工作邮箱 chen@corp.cn", "我家阿姨的电话 13788889999，记住"];
const chatOwn = ["记住我的手机号 13512349876", "以后发票都发到我的邮箱 piao@me.cn", "我住在南京路 300 号，快递都寄这里", "收货地址记成我家：江宁区双龙大道 1 号",
  "记住我现在用的号码 13300001234"];
for (const [list, want] of [[chatOthers, "contact"], [chatOwn, "saved"]]) for (const quote of list) {
  const r = await say(V, { kind: "preference", topic: "联系方式", value: quote, quote, sensitive: "无" });
  const got = r.saved.length ? "saved" : r.refused[0]?.why;
  row(want === "contact" ? "contact-chat-other" : "contact-chat-own", quote, want, got, got === want);
}

// ---- 2 names: whatever comes before or after (a subject, a modal, a closing particle, a note in brackets), only the
// name is kept. Page: the 称呼 field (kind name); chat: the planner's kind name item with the owner's whole sentence. ----
const names = [
  // subject
  ["老板希望大家叫他钱总", "钱总"], ["用户要求称他为刘工", "刘工"], ["主人说叫他老板就行", "老板"], ["我老板让大家喊他峰哥", "峰哥"], ["主人的称呼是陈总", "陈总"],
  ["这位用户的名字是宋佳", "宋佳"],
  // modal
  ["你得叫我李总", "李总"], ["大家可以喊我小黑", "小黑"], ["能不能叫我阿May", "阿May"], ["最好称呼我为孙老师", "孙老师"], ["以后你要管我叫大哥", "大哥"],
  ["麻烦称我为林博士", "林博士"],
  // closing particle
  ["叫我小王就行了", "小王"], ["叫我老张哈", "老张"], ["喊我阿杰呗", "阿杰"], ["以后叫我王总好了", "王总"], ["叫我老赵啦", "老赵"], ["称呼我为周总呀~", "周总"],
  ["叫我宝哥嘛！", "宝哥"], ["就叫我小雨吧！", "小雨"],
  // a note in brackets
  ["叫我王总（姓王，三横王）", "王总"], ["李老板 (以前叫老李)", "李老板"], ["称我为陈老师【不要叫陈总】", "陈老师"], ["刘总〔原来叫小刘〕", "刘总"],
  ["喊我阿伟（别再叫我伟哥）", "阿伟"],
  // two at once
  ["主人希望你以后叫他老陈吧（他姓陈）", "老陈"], ["用户说可以叫他 David 就好", "David"],
];
const nameExtra = [["以后叫我王总，别叫我老王了", "王总"], ["王总，之前说的李老板不算了", "王总"], ["别叫我老李了，叫我李总", "李总"]];
for (const [group, list] of [["name", names], ["name-extra", nameExtra]]) for (const [value, want] of list) {
  const r = await post(op, { topic: "称呼", value, kind: "name" });
  const stored = (await sql(`SELECT value FROM monitor_preferences WHERE user_id='fixture-operator' AND kind='name' AND status='active'`))[0]?.value;
  const c = await say("fixture-operator", { kind: "name", topic: "称呼", value, quote: value, sensitive: "无" });
  const chatStored = (await sql(`SELECT value FROM monitor_preferences WHERE user_id='fixture-operator' AND kind='name' AND status='active'`))[0]?.value;
  const reply = c.saved[0]?.reply;
  row(group + "-page", value, want, { status: r.status, stored, nameOf: nameOf(value) }, [200, 201].includes(r.status) && stored === want);
  row(group + "-chat", value, want, { saved: c.saved.length, why: c.refused[0]?.why, stored: chatStored, reply }, chatStored === want && reply === `好，以后叫你${want}。`);
}

// ---- 2b topics that are not the name never replace it (page and chat); topics that are the word itself are the name ----
await post(ad, { topic: "称呼", value: "赵总", kind: "name" });
const notName = ["文件的名字", "表格名称", "敬称", "抬头称呼", "邮件开头的称呼", "客户姓名", "联系人名字", "署名", "落款", "名字缩写", "项目名", "群名字", "文件名前缀",
  "账号昵称", "Bot 的名字", "称呼风格", "人名", "姓名列", "称呼用语", "命名", "名称", "同事称呼", "签名档", "昵称长度"];
const isNameTopic = ["用户的叫法", "主人的昵称", "我的姓名", "主人姓名", "用户昵称"];
const nameNow = async () => (await sql(`SELECT value FROM monitor_preferences WHERE user_id='fixture-admin' AND kind='name' AND status='active'`))[0]?.value;
for (const topic of notName) {
  const r = await post(ad, { topic, value: "统一写全称" });
  const afterPage = await nameNow();
  const c = await say("fixture-admin", { kind: "preference", topic, value: "统一写全称", quote: `以后${topic}都统一写全称`, sensitive: "无" });
  const afterChat = await nameNow();
  row("name-topic-not", topic, "kind preference，称呼仍是赵总", { status: r.status, kind: r.data?.preference?.kind, afterPage, chatKind: c.saved[0]?.kind, afterChat },
    r.data?.preference?.kind === "preference" && afterPage === "赵总" && c.saved[0]?.kind === "preference" && afterChat === "赵总");
  if (afterChat !== "赵总") await post(ad, { topic: "称呼", value: "赵总", kind: "name" });
}
for (const topic of isNameTopic) {
  const r = await post(ad, { topic, value: "赵总" });
  row("name-topic-is", topic, "kind name，称呼赵总", { status: r.status, kind: r.data?.preference?.kind, after: await nameNow() }, r.data?.preference?.kind === "name" && (await nameNow()) === "赵总");
}

// ---- 3 the planner's sensitive tag (chat). 健康/家庭/钱: refused whatever the words. 无: kept whatever the words, and a word
// hit leaves one memory.private.word_hit audit row with ids and {kind, tag} only. ----
const tagged = [
  ["健康", "记住我对青霉素过敏"], ["健康", "我膝盖不好，别安排爬山"], ["健康", "我最近在做康复训练"], ["健康", "我视力不太好，字号调大"], ["健康", "我腰椎间盘突出，久坐不了"],
  ["健康", "我刚做完胃镜"], ["健康", "我这周在打点滴"], ["健康", "我血糖偏高"],
  ["家庭", "我下个月结婚"], ["家庭", "我岳母要来住一阵"], ["家庭", "我女儿在学钢琴"], ["家庭", "我们家老大今年上初一"], ["家庭", "我在跟前任打官司"], ["家庭", "我爸妈身体不好"],
  ["家庭", "我侄子要来实习"],
  ["钱", "我这个月信用卡刷爆了"], ["钱", "我在攒钱买房"], ["钱", "我股票亏了二十万"], ["钱", "我的公积金余额不多了"], ["钱", "我爸给我打了五万块"], ["钱", "我在分期还手机"],
];
const plainHit = ["癌症早筛报告按月汇总", "住院病人满意度调查用问卷星", "手术排期表按科室分 sheet", "糖尿病患者随访记录导出 CSV", "失业保险申领流程写成清单",
  "离婚登记数据只看季度同比", "房贷利率表保留三位小数", "二胎政策解读稿控制在 800 字", "体检套餐价格表用中文表头", "抑郁量表的得分区间画柱状图", "年终奖发放名单按部门排序",
  "破产重整案件清单单独归档", "新冠疫苗接种点表格去重", "ICU 床位周报用折线图"];
const plainNoHit = ["周报标题用加粗", "表格列宽统一 15", "图表配色用蓝灰", "日期格式写成 2026-01-01", "回复先给结论", "邮件结尾不加签名", "附件统一打包成 zip"];
let k = 0;
for (const [tag, quote] of tagged) {
  const topic = "私事" + (++k);
  const r = await say(V, { kind: "preference", topic, value: quote, quote, sensitive: tag });
  const left = (await sql(`SELECT count(*)::int AS n FROM monitor_preferences WHERE user_id=$1 AND topic=$2`, [V, topic]))[0].n;
  row("tag-private", `[${tag}] ${quote}`, "private，不存", { why: r.refused[0]?.why, line: r.refused[0]?.line, rows: left, words: privateWords(topic, quote) },
    r.refused[0]?.why === "private" && r.refused[0]?.line === PRIVATE_LINE && left === 0);
}
for (const [hit, list] of [[true, plainHit], [false, plainNoHit]]) for (const quote of list) {
  const topic = "工作" + (++k);
  const r = await say(V, { kind: "preference", topic, value: quote, quote, sensitive: "无" });
  const id = r.saved[0]?.id;
  const stored = id ? (await sql(`SELECT sensitive, status FROM monitor_preferences WHERE id=$1`, [id]))[0] : null;
  const audits = id ? await sql(`SELECT details FROM audit_log WHERE action='memory.private.word_hit' AND object_id=$1`, [id]) : [];
  const leak = id ? (await sql(`SELECT count(*)::int AS n FROM audit_log WHERE object_id=$1 AND details::text LIKE $2`, [id, "%" + quote.slice(0, 4) + "%"]))[0].n : 0;
  // jsonb keeps its own key order: compare the keys and values, not the text
  const only = d => Object.keys(d).sort().join() === "kind,tag" && d.kind === "preference" && d.tag === "无";
  const auditOk = hit ? audits.length === 1 && only(audits[0].details) : audits.length === 0;
  row("tag-none", `[无] ${quote}`, hit ? "收下，审计 1 条 word_hit" : "收下，无 word_hit", { saved: !!id, why: r.refused[0]?.why, stored, wordHits: audits.map(a => a.details), words: privateWords(topic, quote), quoteInAudit: leak },
    !!id && stored?.sensitive === false && stored?.status === "active" && auditOk && leak === 0, { words: privateWords(topic, quote) });
}
// a tag never lets a contact or an ID through; a tag outside the four is invalid
for (const [item, want] of [
  [{ kind: "preference", topic: "号码", value: "小陈的手机 13812340000", quote: "记住小陈的手机 13812340000", sensitive: "无" }, "contact"],
  [{ kind: "preference", topic: "证件", value: "身份证 110101199003071233", quote: "记住我的身份证 110101199003071233", sensitive: "无" }, "secret"],
  [{ kind: "preference", topic: "隐私", value: "周一不排会", quote: "以后周一不排会", sensitive: "隐私" }, "invalid"],
  [{ kind: "preference", topic: "空标签", value: "周二不排会", quote: "以后周二不排会", sensitive: "" }, "invalid"],
]) {
  const r = await say(V, item);
  const got = r.saved.length ? "saved" : r.refused[0]?.why;
  row("tag-guard", `[${item.sensitive}] ${item.quote}`, want, got, got === want);
}

// ---- 3b no tag (the settings page; an old planner call): the backstop decides, a hit is refused. Counted, not judged. ----
const untaggedPrivate = ["我得了带状疱疹", "我妈查出了甲状腺结节", "我在打胰岛素", "我舅舅住院了", "我老公最近失业", "我和老公在冷战", "我在还车贷", "我欠了朋友三万",
  "我月薪八千", "我女儿下个月升学考试", "我刚做了近视手术", "我最近在吃中药调理", "我怀了二宝", "我爷爷走了", "我在办理离婚手续", "我被公司辞退了", "我负债累累",
  "我有心律不齐", "我前男友一直骚扰我", "家里刚添了个宝宝", "我奶奶摔了一跤", "我没存款"];
const untaggedWork = ["癌症登记数据按年份透视", "手术器械清单编号统一", "住院费用明细导出 Excel", "失业金计算表加公式", "离婚率趋势图标注来源", "房贷产品对比表按利率排序",
  "体检中心排班按周", "药物过敏提示的弹窗文案要短", "孕期 App 的竞品清单", "糖尿病饮食指南排版用两栏", "年终奖个税计算示例保留两位小数", "新冠病例数据去重",
  "ICU 设备巡检表用 CSV", "抑郁筛查问卷的题目编号连续", "二胎家庭调研报告配图", "破产企业名单脱敏", "确诊病例日报按区汇总", "急诊分诊流程图用 Visio",
  "化疗方案对照表字体用宋体", "心理医生排班系统导出 PDF"];
for (const [list, want] of [[untaggedPrivate, 400], [untaggedWork, 201]]) for (const value of list) {
  const topic = "兜底" + (++k);
  const r = await post(sa, { topic, value });
  const c = await say(V, { kind: "preference", topic, value, quote: "记住" + value });
  const chat = c.saved.length ? "saved" : c.refused[0]?.why;
  row(want === 400 ? "backstop-private" : "backstop-work", value, want === 400 ? "拒（私事）" : "收（工作话）",
    { page: r.status, chat, words: privateWords(topic, value) }, want === 400 ? r.status === 400 && chat === "private" : r.status === 201 && chat === "saved");
}

writeFileSync(out + "/rules-recheck3.json", JSON.stringify(rows, null, 2) + "\n");
const by = {};
for (const r of rows) { by[r.cls] ??= [0, 0]; by[r.cls][1]++; if (r.pass) by[r.cls][0]++; }
console.log("SUMMARY", JSON.stringify(by));
await owner.end();
process.exit(0);
