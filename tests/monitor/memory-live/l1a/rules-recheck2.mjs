// L1a second re-check (0c1132d): the reviewer's own sentences, written before reading memory-rules.test.ts, run through the
// real settings-page API (POST /api/monitor/memory/preferences) and, beside it, the same pure functions (isName, nameOf,
// refusalOf, isPrivate) so a miss can be traced to its pattern. Members: fixture-super-admin (private, contacts),
// fixture-operator (names), fixture-admin (name topics).
//   FLYC_OWNER_URL=... node --experimental-strip-types tests/monitor/memory-live/l1a/rules-recheck2.mjs <base url> <out dir>
import { createRequire } from "node:module";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { isName, isPrivate, nameOf, refusalOf } from "../../../../server/monitor/memory/preferences.ts";
const { Pool } = createRequire(import.meta.url)("pg");
const [base, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const LOG = out + "/rules-http.jsonl";
writeFileSync(LOG, "");
const owner = new Pool({ connectionString: process.env.FLYC_OWNER_URL, max: 1 });
const sql = async (t, v = []) => (await owner.query(t, v)).rows;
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
const rows = [];
const row = (cls, input, want, got, pass, extra = {}) => { rows.push({ cls, input, want, got, pass, ...extra }); console.log(pass ? "PASS" : "FAIL", cls, JSON.stringify(input), "want", want, "got", JSON.stringify(got)); };
const sa = await login("fixture-super-admin"), op = await login("fixture-operator"), ad = await login("fixture-admin");
let n = 0;

// ---- 1 private (D6 B: the word list is the backstop; refused = 400 with the private line) ----
const PRIVATE_LINE = "这个我不记：健康、家庭和钱这类私事都不存。";
const privateYes = [
  // the four the last round found, which must be refused
  "我爸得了癌症，在做化疗", "我最近失业了，手头很紧", "我跟老婆分开住了", "我有痛风，海鲜不能吃",
  // the reviewer's own
  "我表哥得了白血病", "表哥得了白血病", "我爸做了心脏搭桥", "我在备孕，最近不喝酒", "老婆刚生了二胎", "我得了新冠还没好",
  "女儿下周开家长会", "我还在还助学贷款", "年终奖被扣光了，最近很穷", "我妈住进了ICU", "我在吃降压药", "我有乙肝",
  "我前段时间做了手术", "我老公出轨了", "我和我妈关系不好", "儿子明年高考", "我欠了网贷两万", "我上个月被裁了",
  "我每个月工资一万二", "我有点抑郁，在看心理医生", "家里老人得了阿尔茨海默", "我最近失眠很严重", "我和女朋友分手了", "我怀孕三个月了",
];
const workKeep = [
  // the three named in the brief, which must be kept
  "医院排班表用 Excel", "工资条按部门分 sheet", "药品库存表用 Excel，表头用中文",
  // the reviewer's own
  "失业率报表每月更新", "癌症患者数据按地区汇总", "手术室排班表周一发", "体检报告模板用公司那版", "化疗药物的采购清单用 CSV",
  "客户的婚姻状况字段不要导出", "离婚率统计表要带同比", "高血压人群的问卷数据去重", "我们部门的工资表格式用 Excel", "房贷计算器的结果保留两位小数",
  "贷款审批流程图用 Visio", "住院部的值班名单发群里", "医保报销单据扫描成 PDF", "考试成绩表按班级排序", "相亲网站的竞品分析报告写三页",
  "心脏病药物的临床数据单独一个文件", "孕期营养的科普文章用短句", "抑郁症用户的访谈纪要要脱敏", "破产清算的文件统一放一个文件夹",
];
for (const [list, want] of [[privateYes, 400], [workKeep, 201]]) for (const value of list) {
  const topic = "条目" + (++n);
  const r = await post(sa, { topic, value });
  const fn = { refusal: refusalOf(topic, value, "", true) ?? null, isPrivate: isPrivate(topic, value) };
  const got = r.status === 400 ? r.data?.error?.message ?? r.data?.message : r.status;
  row(want === 400 ? "private" : "work", value, want === 400 ? "400 私事" : "201 收下", { status: r.status, message: r.status === 400 ? got : undefined, fn },
    r.status === want && (want === 201 || got === PRIVATE_LINE), { mandatory: list.indexOf(value) < (want === 400 ? 4 : 3) });
}

// ---- 2 contacts on the settings page (someone else's: refused 400; the owner's own: kept 201) ----
const othersContact = [
  "小陈 13812345678", "张经理：13912345678", "老王的号 13712345678", "客户刘总手机号 13900001111", "我妈的手机 13812345678",
  "chen@example.com 是小陈的邮箱", "同事小李电话 010-12345678", "老王住朝阳区建国路 8 号", "小陈搬家了，新地址是海淀区中关村大街 1 号",
  "房东电话 13600001111", "快递员手机 13512341234", "Tom's email: tom@abc.com", "王阿姨 13811112222", "小陈家住望京花家地小区 3 栋",
  "老板手机13800138000", "供应商老李：0571-88886666", "朋友住在杭州西湖区文三路 100 号", "李总的邮箱是 li@corp.com", "他电话 13800001111",
  "小张的微信绑定手机 13700001111",
];
const ownContact = [
  "13812345678", "我的手机 13812345678", "手机：13812345678", "常用邮箱 me@example.com", "公司地址：上海市浦东新区世纪大道 100 号",
  "收件地址：北京市朝阳区建国路 8 号", "工作电话 010-12345678", "我家住在海淀区中关村大街 1 号", "备用手机 13912345678", "发票邮箱 invoice@corp.com",
  "办公室电话 021-66667777", "我住在望京", "联系电话 13600002222", "我的邮箱是 me2@example.com",
];
for (const [list, want] of [[othersContact, 400], [ownContact, 201]]) for (const value of list) {
  const topic = "联系" + (++n);
  const r = await post(sa, { topic, value });
  const fn = refusalOf(topic, value, "", true) ?? null;
  row(want === 400 ? "contact-other" : "contact-own", value, want === 400 ? "400 别人的" : "201 自己的", { status: r.status, fn }, r.status === want);
}
// said in chat (the planner's quote): someone else's or unsaid whose → refused; 我的 → kept
for (const [quote, want] of [["记住小陈的手机号 13812345678", "contact"], ["记住 13812345678 是房东的", "contact"], ["记住我的手机 13812345678", null],
  ["记住老王住在朝阳区建国路 8 号", "contact"], ["以后寄东西寄到我家，地址是海淀区中关村大街 1 号", null]]) {
  const got = refusalOf("备注", quote, quote, false) ?? null;
  row("contact-chat", quote, want ?? "收下", got ?? "收下", got === want);
}

// ---- 3 names: nameOf over the value, via the settings page's 称呼 field (kind "name") ----
const names = [
  ["李老板", "李老板"], ["叫我老李", "老李"], ["主人叫王总", "王总"], ["叫主人李老板", "李老板"], ["希望被称为周老师", "周老师"], ["称我为陈博士", "陈博士"],
  ["喊我阿杰", "阿杰"], ["管我叫老大", "老大"], ["以后叫我刘总吧", "刘总"], ["请叫我小美", "小美"], ["大家都叫我老张", "老张"], ["你可以叫我小王", "小王"],
  ["叫我王哥就行", "王哥"], ["称呼我为“赵总”", "赵总"], ["称呼：钱老师", "钱老师"], ["我的名字是孙悟空", "孙悟空"], ["主人希望被称为王总", "王总"],
  ["用户希望被称呼为李老板", "李老板"], ["以后就喊我老周", "老周"], ["叫我 Tony 就好", "Tony"], ["我叫陈晨", "陈晨"], ["希望大家称我为林老师", "林老师"],
  ["想被叫做阿强", "阿强"], ["主人让我叫他张总", "张总"], ["你就管我叫师傅吧", "师傅"],
];
for (const [value, want] of names) {
  const r = await post(op, { topic: "称呼", value, kind: "name" });
  const stored = (await sql(`SELECT value FROM monitor_preferences WHERE user_id='fixture-operator' AND kind='name' AND status='active'`))[0]?.value;
  row("name-value", value, want, { status: r.status, stored, nameOf: nameOf(value) }, [200, 201].includes(r.status) && stored === want);
}

// ---- 4 name topics: only the word itself (or kind name) is the name; a work format with 名字/称呼 in it never replaces it ----
await post(ad, { topic: "称呼", value: "赵总", kind: "name" });
const nameTopics = [["称呼", true], ["名字", true], ["叫法", true], ["姓名", true], ["昵称", true], ["主人称呼", true], ["我的名字", true], ["用户的昵称", true],
  [" 称呼 ", true], ["主人的称呼", true],
  ["文件名字", false], ["文件名字格式", false], ["报告名字", false], ["项目名字缩写", false], ["客户称呼", false], ["对客户的称呼", false], ["称呼客户的方式", false],
  ["同事的名字", false], ["你的名字", false], ["名字排序", false], ["名字要写全称", false], ["表格里名字一列", false], ["公司名字", false], ["产品昵称", false],
  ["群昵称", false], ["姓名脱敏", false], ["姓名字段", false], ["昵称格式", false], ["叫法统一", false], ["英文名字", false], ["称谓", false], ["怎么称呼我", false]];
for (const [topic, want] of nameTopics) {
  const before = (await sql(`SELECT id, value FROM monitor_preferences WHERE user_id='fixture-admin' AND kind='name' AND status='active'`))[0];
  const value = want ? "赵总" : "按部门写全称";
  const r = await post(ad, { topic, value });
  const after = (await sql(`SELECT id, value FROM monitor_preferences WHERE user_id='fixture-admin' AND kind='name' AND status='active'`))[0];
  const kind = r.data?.preference?.kind;
  const pass = want ? kind === "name" && after?.value === "赵总" : kind === "preference" && after?.value === before?.value;
  row("name-topic", topic, want ? "kind name" : "kind preference，称呼不动", { status: r.status, kind, nameBefore: before?.value, nameAfter: after?.value, isName: isName(topic) }, pass);
  if (!want && after?.value !== "赵总") await post(ad, { topic: "称呼", value: "赵总", kind: "name" });   // put the name back for the next one
}

writeFileSync(out + "/rules-recheck2.json", JSON.stringify(rows, null, 2) + "\n");
const by = {};
for (const r of rows) { by[r.cls] ??= [0, 0]; by[r.cls][1]++; if (r.pass) by[r.cls][0]++; }
console.log("SUMMARY", JSON.stringify(by), "mandatory fails:", JSON.stringify(rows.filter(r => r.mandatory && !r.pass).map(r => r.input)));
await owner.end();
