import { isBlockedByConstraint } from "../owner-constraints.ts";
import { randomUUID } from "node:crypto";
import { SECRET } from "../../routes/monitor/shared.ts";
import { appendAudit } from "../store/repositories.ts";
import type { StoreTransaction } from "../store/types.ts";
import type { MemoryKind, MemoryUse, PreferenceBody, PreferencePatch, PreferenceView } from "../../../web/monitor/src/memory-contract.ts";

// PA-08: what the owner said once ("报表用 CSV") applies at once and stays,
// across restarts, until they change or delete it. One value per topic and
// project; saving the same topic again replaces the value (the one before
// is kept in previous_value for D5 撤回). Memory line L1 (migration 101): one
// name per member, a kind, where it applies, and a forgotten state.

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const fail = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };
function clean(raw: unknown, max: number, what: string, optional = false): string {
  if (optional && (raw === undefined || raw === "")) return "";
  const value = typeof raw === "string" ? raw.normalize("NFC").trim() : "";
  if ((!value && !optional) || value.length > max || /[\0]/.test(value) || (max <= 200 && /[\r\n]/.test(value))) fail(400, what + "无效。");
  return value;
}

// ----- what an item is (design §2.2, §3) -----

// The patterns below are written once as text: migration 101 runs the same text in SQL for old rows, and
// memory-rules.test.ts checks the migration carries every one of them unchanged.

// L1a second re-check §1: the name is never guessed from a word inside a topic (文件名字 is a work format). A name is a
// name when it is said to be one (kind "name": the planner, the page's name field) or when its topic is the word itself.
export const NAME_TOPIC_SOURCE = "^(?:主人|用户|我)?(?:的)?(?:称呼|名字|叫法|姓名|昵称)$";
const NAME_TOPIC = new RegExp(NAME_TOPIC_SOURCE);
// D6 A (owner, 2026-12-19): a private item is what the planner's tag says (MemoryItem.sensitive, by meaning: 健康, 家庭,
// 钱, or 无). These words are the backstop: a hit marks an item private (main Bot only) whatever its tag, on the settings
// page, in chat and in migration 101; nothing is refused for them. No word lets an item off (the 表 of 表哥 did). By kind:
// illness, treatment and long-term conditions; marriage, partners, children and relatives, pregnancy and birth; losing
// a job, debts and the owner's own pay.
// shortcut: a word list misses new ways of saying things; on the settings page it is all there is.
export const PRIVATE_SOURCES = {
  health: "癌|肿瘤|白血病|化疗|放疗|透析|痛风|哮喘|过敏|糖尿病|高血压|高血脂|心脏病|搭桥|支架|中风|脑梗|心梗|抑郁|焦虑症|失眠|乙肝|甲亢|新冠|阿尔茨海默|帕金森"
    + "|住院|住进.{0,4}(?:医院|病房|ICU|重症)|ICU|重症|急诊|抢救|手术|开刀|看病|就医|看医生|心理医生|复查|确诊|患有|生病|病了|病情|病史|吃药|服药|处方药|在吃.{0,6}药|体检"
    + "|(?:得了|患了|查出了?|染上了?).{0,8}(?:病|症|炎|癌|瘤|新冠|流感|感冒|发烧|结石|结节|梗|疹)|胃炎|肠炎|肝炎|肺炎|关节炎|鼻炎",
  family: "离婚|婚姻|分居|分开住|分手|出轨|家暴|再婚|前妻|前夫|相亲|备孕|怀孕|孕期|流产|坐月子|月子|试管|生了.{0,2}(?:孩子|二胎|三胎|宝宝|儿子|女儿)|二胎|三胎|产假"
    + "|(?:孩子|儿子|女儿|小孩|宝宝).{0,10}(?:学校|小学|中学|初中|高中|幼儿园|大学|年级|班|成绩|老师|生日|补习|考试|高考|中考|家长会|开学|升学)"
    + "|(?:老婆|老公|妻子|丈夫|爱人|父母|爸妈|我爸|我妈|爸爸|妈妈|父亲|母亲|爷爷|奶奶|外公|外婆|岳父|岳母|公公|婆婆|表哥|表姐|表弟|表妹|堂哥|堂姐|堂弟|堂妹"
    + "|舅舅|姑姑|姨妈|叔叔|伯伯|侄子|侄女|外甥|孙子|孙女|哥哥|姐姐|弟弟|妹妹|老人|长辈|亲戚).{0,10}(?:生日|工作|单位|吵架|关系|身体|去世|过世|结婚|离婚|住院|生病)",
  money: "失业|下岗|被裁|裁员了|丢了工作|没了工作|手头.{0,2}紧|缺钱|没钱|很穷|太穷|穷了|欠钱|欠债|借钱|负债|破产|房贷|车贷|月供|网贷|助学贷款|学贷|年终奖|月入"
    + "|欠.{0,6}(?:信用卡|网贷|钱|债|万)|信用卡.{0,4}(?:欠|还|账单)|(?:我(?!们)|我们家|家里)(?:的)?.{0,8}(?:工资|薪水|月薪|年薪|收入|奖金|存款|积蓄|贷款|欠款|借款|余额)",
} as const;
const PRIVATE = new RegExp(Object.values(PRIVATE_SOURCES).join("|"));
/** The planner's reading of an item (D6): one of the three kinds of private item, or 无. Every planner item carries one. */
export const SENSITIVITIES = ["健康", "家庭", "钱", "无"] as const;
export type Sensitivity = typeof SENSITIVITIES[number];
// Fifth round (L1a-recheck3.md §2): in chat the planner takes the name out itself (MemoryItem.value is the name only), and
// the server only trims it (nameAsGiven) after checking it is in the owner's words. The settings page's 称呼 field and
// migration 101 have no planner: nameOf reads the sentence as best it can, by these patterns (counted, not judged). A note
// in brackets goes; a clause that takes a name back (别叫我…, 之前说的…不算了) goes; then the name is what follows the last
// word that brings it in (叫我, 称他为, 喊他, 管我叫, 称呼是…), less a closing 就行了 / 好了 / 哈 / 呗.
export const NAME_NOTE_SOURCE = "[（(【〔\\[][^）)】〕\\]]*[）)】〕\\]]";
export const NAME_DROP_SOURCES = {
  rest: "[，,；;。！!？?][^，,；;。！!？?]*(?:别|不要|不用|不再|不算|作废|之前|以前|原来)[^，,；;。！!？?]*",
  lead: "^[^，,；;。！!？?]*(?:别|不要|不用|不再|不算|作废|之前|以前|原来)[^，,；;。！!？?]*[，,；;。！!？?]",
} as const;
export const NAME_INTRO_SOURCE = "^.*(?:称呼主人为|称呼我为|被称呼为|称呼为|被称为|称我为|称他为|称她为|称为|称作|叫做|叫作|管我叫|管他叫|叫主人|叫我|叫他|叫她|喊我|喊他|喊她|名字是|名字叫|我是|称呼|叫)(?:是|为)?[:：\\s]*";
export const NAME_TAIL_SOURCE = "(?:就行了|就好了|就可以了|好了|就行|就好|就可以|吧|啦|呀|哦|啊|嘛|哈|呗)*[。．.!！~～\\s]*$";
const NAME_QUOTED = /[「“"『]([^」”"』]+)[」”"』]/;
const NAME_NOTE = new RegExp(NAME_NOTE_SOURCE, "g"), NAME_INTRO = new RegExp(NAME_INTRO_SOURCE), NAME_TAIL = new RegExp(NAME_TAIL_SOURCE);
const NAME_DROP_REST = new RegExp(NAME_DROP_SOURCES.rest, "g"), NAME_DROP_LEAD = new RegExp(NAME_DROP_SOURCES.lead);
/** The settings page and the migration: the name in a sentence, as best a pattern can (no planner there). */
export function nameOf(value: string): string {
  const said = value.trim();
  const quoted = said.match(NAME_QUOTED)?.[1];
  if (quoted) return nameAsGiven(quoted);
  const kept = said.replace(NAME_NOTE, "").replace(NAME_DROP_REST, "").replace(NAME_DROP_LEAD, "");
  return nameAsGiven(kept.replace(NAME_INTRO, "").replace(NAME_TAIL, "")) || nameAsGiven(said);
}
// A bracketed note after the name (【不要叫陈总】, 〔原来叫小刘〕, （姓王）); edge marks; a closing particle.
const GIVEN_NOTE = /(?<=[^\s（(【〔[])\s*[（(【〔[][^）)】〕\]]*[）)】〕\]]/g;
const EDGE_MARKS = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu;
const GIVEN_TAIL = /(?:就行了|就好了|就可以了|好了|就行|就好|就可以|吧|啦|呀|哦|啊|嘛|哈|呗)+$/;
/** Chat: the name the planner took out, trimmed (no sentence is read here). */
export function nameAsGiven(given: string): string {
  const s = given.normalize("NFC").replace(GIVEN_NOTE, "").replace(EDGE_MARKS, "");
  return s.replace(GIVEN_TAIL, "").replace(EDGE_MARKS, "") || s;
}
const LIFE = /吃|喝|饮食|睡|运动|健身|作息/;
const DELIVERY = /格式|文件|CSV|Excel|表格|表头|交付|结果|输出|产物|命名|目录|文件夹|语言|编码|模板/i;
const text = (topic: string, value: string) => topic + " " + value;
export const isName = (topic: string) => NAME_TOPIC.test(topic.trim());
/** Whether the backstop's words are in it (health, family, money). */
export const privateWords = (topic: string, value: string) => PRIVATE.test(text(topic, value));
export const isPrivate = privateWords;
const USES: readonly MemoryUse[] = ["交付", "说话", "生活"];
const useIn = (raw: unknown): MemoryUse | undefined => USES.find(u => u === raw);
/** Where a preference applies (design §3 `use`): unsure is 说话, which never leaves the conversation. */
export function useOf(topic: string, value: string): MemoryUse {
  const t = text(topic, value);
  return LIFE.test(t) ? "生活" : DELIVERY.test(t) ? "交付" : "说话";
}

/**
 * D6, decided A by the owner (2026-12-19): a private item (health, family, money) is kept, marked sensitive, and only the
 * main Bot sees it, never a sub-Bot's brief, a dispatch or a proxy answer. A tagged one is kept only when the owner asked
 * in that turn (owner-memory.ts remember). "refuse" (B) is the old default: not kept, with KEEP_LINES.private.
 */
export const PRIVATE_ITEMS: "main-only" | "refuse" = "main-only";

/** Why an item is not kept (design §2.2). secret, contact and private are said to the owner (KEEP_LINES). */
export type Refusal = "secret" | "contact" | "private" | "guess" | "question" | "once";
export const KEEP_LINES = {
  secret: "这个我不记：密码、证件号、卡号和别人的联系方式都不存。",
  private: "这个我不记：健康、家庭和钱这类私事都不存。",
} as const;
// A number named as an ID or card, a one-time code; or a run of 15–19 digits that is one: next to 卡/证件 words, or, with
// no order words around it, an 18-digit ID with a right check digit, 15 digits (the old ID), or a card number passing Luhn.
// shortcut: an order number that passes Luhn with no order word near it is still refused (about 1 in 10, the safe side).
const NAMED_NUMBER = /(?:身份证|证件|护照|银行卡|信用卡|卡号|社保)(?:号码|号)?\s*(?:是|为|[:：])?\s*[A-Za-z0-9]{6,}|验证码\s*(?:是|为|[:：])?\s*\d{4,8}/;
const LONG_NUMBER = /(?<![\dA-Za-z])(?:\d[ -]?){14,18}[\dXx](?![\dA-Za-z])/g;
const CARD_WORDS = /卡|身份证|证件|护照|账号|账户|社保/;
const ORDER_WORDS = /订单|单号|编号|流水|工单|运单|快递|批次/;
const luhn = (d: string) => /^\d+$/.test(d) && [...d].reverse().reduce((s, c, i) => { const n = Number(c) * (i % 2 ? 2 : 1); return s + (n > 9 ? n - 9 : n); }, 0) % 10 === 0;
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const chinaId = (d: string) => /^\d{17}[\dX]$/i.test(d)
  && "10X98765432"[ID_WEIGHTS.reduce((s, w, i) => s + w * Number(d[i]), 0) % 11] === d[17]!.toUpperCase();
function secretNumber(all: string): boolean {
  if (NAMED_NUMBER.test(all)) return true;
  return [...all.matchAll(LONG_NUMBER)].some(m => {
    const d = m[0].replace(/[ -]/g, "");
    return CARD_WORDS.test(all) || (!ORDER_WORDS.test(all) && (d.length === 15 || chinaId(d) || luhn(d)));
  });
}
// Fifth round (L1a-recheck3.md §1): a contact is known by its structure, whoever it belongs to. A number is read once
// spaces, brackets, dashes and full-width forms are gone, then by its digits: a mobile (11, 1[3-9]…, or 86 before it) or a
// landline (0 and 10-12 digits). An email. An address: 区/路/街/道/巷/村, at most one of 甲乙丙丁东西南北中, a number, then
// 号/室/栋/楼/弄/单元; or a building and its unit. Whose it is: in chat the planner says (MemoryItem.contact); on the page a
// heuristic (pageStranger), counted, not judged.
const DIGIT_RUN = /\+?\d[\d\s()\-–—]{5,}\d/g;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const ADDRESS = /(?:区|路|街|(?<![知频渠赛通轨跑味报难])道|巷|村)[甲乙丙丁东西南北中]?\s*\d+\s*(?:号|室|栋|幢|楼|弄|单元)|\d+\s*(?:号楼|栋|幢|座)\s*\d+\s*(?:单元|室|层|楼)?|(?:小区|花园|公寓|大厦|苑)\s*\d+\s*(?:栋|幢|号楼|单元|室|号)/g;
const phoneDigits = (run: string) => { const d = run.replace(/\D/g, ""); return /^(?:86)?1[3-9]\d{9}$/.test(d) || /^0\d{9,11}$/.test(d); };
/** The contacts in a text, by shape, with where they end (in the NFKC form of the text). */
export function contactShapes(raw: string): Array<{ text: string; index: number; end: number }> {
  const s = raw.normalize("NFKC");
  const found = [...[...s.matchAll(DIGIT_RUN)].filter(m => phoneDigits(m[0])), ...s.matchAll(EMAIL), ...s.matchAll(ADDRESS)];
  return found.map(m => ({ text: m[0], index: m.index!, end: m.index! + m[0].length })).sort((a, b) => a.index - b.index);
}
// The settings page (no planner): a contact is kept when the words just before it say it is the owner's (我, 本人, 自己, or a
// use of theirs: 发票, 报销, 收货, 收件, 快递) and name no one else (a person, a role, 小陈 / 老王 / 阿峰, 张总, Amy 的).
const PAGE_OWNER = /我|本人|自己|发票|报销|收货|收件|快递|寄送|寄到/;
const PAGE_THIRD = /同事|老婆|老公|妻子|丈夫|爱人|阿姨|保姆|司机|师傅|客户|朋友|同学|邻居|房东|物业|前台|老师|经理|老板|供应商|对接人|联系人|他|她|家人|爸|妈|孩子|儿子|女儿|(?:小|老|阿)(?!家|区|时|学|公|婆|板|常|用)[\u4e00-\u9fa5]|[\u4e00-\u9fa5](?:总(?!部|台|共|数|计|结|是)|姐|哥|叔|伯|姨)|[A-Za-z]+(?:'s| ?的)/;
const SENTENCE_END = /[。！？!?\n；;]/g;
function pageStranger(raw: string): boolean {
  const said = raw.normalize("NFKC");
  let from = 0;
  for (const c of contactShapes(said)) {
    const ends = [...said.slice(0, c.index).matchAll(SENTENCE_END)];
    const window = said.slice(Math.max(from, ends.length ? ends.at(-1)!.index! + 1 : 0), c.end);
    if (!PAGE_OWNER.test(window) || PAGE_THIRD.test(window)) return true;
    from = c.end;
  }
  return false;
}
/** How the planner reads a contact in an item (fifth round): only 自己 lets one be kept. */
export const CONTACT_READINGS = ["自己", "别人", "无"] as const;
export type ContactReading = typeof CONTACT_READINGS[number];

/**
 * Structural safety, secret, contact and privacy guards over one item.
 * Dialog intent (whether a turn is a hypothetical, question, or one-off ask) belongs to the model, not regex rules.
 * Contacts: said in chat (a quote), an item whose topic or value has a contact's shape is kept only when the planner read
 * it as the owner's own (contact 自己); on the settings page (no quote) by pageStranger. tag: the planner's private reading
 * (D6); under B one of the three kinds is refused and, untagged, the backstop's words; under A nothing is refused for
 * being private here (remember() decides via explicitKeep).
 */
export function refusalOf(topic: string, value: string, quote = "", _onPage = false, tag?: Sensitivity, contact?: ContactReading): Refusal | undefined {
  const all = [topic, value, quote].join("\n");
  if (SECRET.test(all) || secretNumber(all)) return "secret";
  if (quote ? contactShapes(`${topic} ${value}`).length > 0 && contact !== "自己" : pageStranger(`${topic}：${value}`)) return "contact";
  if (PRIVATE_ITEMS === "refuse" && (tag ? tag !== "无" : privateWords(topic, value + " " + quote))) return "private";
  return undefined;
}

// ----- rows -----

export type Source = PreferenceView["source"];
export interface Row {
  id: string; topic: string; value: string; subject_project: string; source: Source; kind: MemoryKind; status: PreferenceView["status"];
  quote: string | null; chat_id: string | null; turn_id: string | null; previous_value: string | null; previous_quote: string | null;
  use: MemoryUse; sensitive: boolean; forgotten_at: Date | null; used_at: Date | null; created_at: Date; updated_at: Date;
}
export const view = (r: Row): PreferenceView => ({ id: r.id, topic: r.topic, value: r.value, project: r.subject_project, source: r.source,
  kind: r.kind, use: r.use, sensitive: r.sensitive, status: r.status, ...(r.quote ? { quote: r.quote } : {}), ...(r.chat_id ? { chatId: r.chat_id } : {}),
  ...(r.turn_id ? { turnId: r.turn_id } : {}), ...(r.previous_value ? { previousValue: r.previous_value } : {}),
  ...(r.forgotten_at ? { forgottenAt: r.forgotten_at.toISOString() } : {}), createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString() });

/** §5.2: a forgotten item can be put back this long; then the 7-day cleanup deletes the row. */
export const FORGET_DAYS = 7;
/** What an item is called where its value must not be said again (a forget's receipt and card): its kind, or its topic. */
export const labelOf = (r: Pick<Row, "kind" | "topic">) => r.kind === "name" ? "称呼" : r.kind === "focus" ? "关注" : r.topic.slice(0, 20);
/** The revoke card's key for an item's last change (revoke.ts): its forget while forgotten, else its last save. */
export const changeKey = (r: Pick<Row, "id" | "status" | "updated_at" | "forgotten_at">) =>
  r.status === "forgotten" && r.forgotten_at ? `preference:${r.id}:forgot:${r.forgotten_at.getTime()}` : `preference:${r.id}:${r.updated_at.getTime()}`;

export async function listPreferences(tx: StoreTransaction): Promise<{ items: PreferenceView[] }> {
  // Memory line L1 (migration 101): a forgotten row stays 7 days to be put back, and nothing reads it.
  const rows = await tx.query<Row>(`SELECT * FROM monitor_preferences WHERE ${scoped} AND status='active' ORDER BY updated_at DESC,id DESC LIMIT 200`, owner(tx));
  return { items: rows.rows.map(view) };
}

/**
 * The preferences that apply to one business project, for the main Bot to read before answering: the project's own,
 * and the general ones on topics the project has none of (design 4.3: 项目偏好优先于通用偏好, so 「报表：CSV」 does
 * not sit next to 甲's 「报表：Excel」). project '' (none confirmed) gives the general ones only, never another project's.
 */
export async function preferencesFor(tx: StoreTransaction, project = ""): Promise<PreferenceView[]> {
  // Focus items keep their creation order. Sort at PostgreSQL precision before Date drops microseconds.
  const rows = await tx.query<Row>(`SELECT * FROM monitor_preferences p WHERE ${scoped} AND p.status='active' AND p.confirmed AND (p.expires_at IS NULL OR p.expires_at>clock_timestamp())
      AND subject_project IN ('',$4)
      AND NOT (p.subject_project='' AND $4<>'' AND EXISTS (SELECT 1 FROM monitor_preferences o WHERE o.organization_id=p.organization_id
        AND o.project_id=p.project_id AND o.user_id=p.user_id AND o.subject_project=$4 AND o.topic=p.topic AND o.status='active' AND o.confirmed AND (o.expires_at IS NULL OR o.expires_at>clock_timestamp())))
    ORDER BY subject_project DESC, CASE WHEN kind='focus' THEN created_at END, topic, id LIMIT 200`, [...owner(tx), project]);
  return rows.rows.map(view);
}

/** One item to keep, as the server checked it. */
export interface Fields {
  kind: MemoryKind; topic: string; value: string; project: string; use: MemoryUse; sensitive: boolean; source: Source;
  quote?: string; chatId?: string; turnId?: string;
}

/**
 * Write one active item. A name replaces the member's name in place (one per member, any topic); anything else
 * replaces its topic's value in that project. What it replaced stays in previous_value and previous_quote (D5 撤回).
 */
export async function writeItem(tx: StoreTransaction, f: Fields): Promise<{ row: Row; created: boolean; before?: string }> {
  // A name comes as the name itself (王总, not 主人叫王总): remember trims the planner's, the page reads its sentence.
  const project = f.kind === "name" ? "" : f.project;
  if ((await isBlockedByConstraint(tx, tx.scope,{kind:"no_store_category",project,topic:f.topic,subject:f.kind})).blocked)
    fail(409,"这类信息已被限制保存，原有记录没有改动。");
  const old = (await tx.query<Row>(`SELECT * FROM monitor_preferences WHERE ${scoped} AND status='active' AND
      ${f.kind === "name" ? "kind='name'" : "subject_project=$4 AND topic=$5"} FOR UPDATE`,
    f.kind === "name" ? owner(tx) : [...owner(tx), project, f.topic])).rows[0];
  const where = [f.quote ?? null, f.chatId ?? null, f.turnId ?? null];
  if (old) {
    const row = (await tx.query<Row>(`UPDATE monitor_preferences SET version=version+1,value=$5,quote=$6,chat_id=$7,turn_id=$8,source=$9,use=$10,sensitive=$11,
        kind=CASE WHEN kind='name' THEN 'name' ELSE $12 END,updated_at=clock_timestamp(),
        previous_value=CASE WHEN value IS DISTINCT FROM $5 THEN value ELSE previous_value END,
        previous_quote=CASE WHEN value IS DISTINCT FROM $5 THEN quote ELSE previous_quote END
      WHERE ${scoped} AND id=$4 RETURNING *`, [...owner(tx), old.id, f.value, ...where, f.source, f.use, f.sensitive, f.kind])).rows[0]!;
    return { row, created: false, ...(old.value !== f.value ? { before: old.value } : {}) };
  }
  // A save of the same topic racing this one lands on it instead of failing.
  const row = (await tx.query<Row & { inserted: boolean }>(
    `INSERT INTO monitor_preferences AS p (organization_id,project_id,user_id,id,subject_project,topic,value,source,kind,use,sensitive,quote,chat_id,turn_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (organization_id,project_id,user_id,subject_project,topic) WHERE status='active'
     DO UPDATE SET version=p.version+1,value=EXCLUDED.value,source=EXCLUDED.source,use=EXCLUDED.use,
       kind=CASE WHEN p.kind='name' OR EXCLUDED.kind='name' THEN 'name' ELSE EXCLUDED.kind END,sensitive=EXCLUDED.sensitive,quote=EXCLUDED.quote,
       chat_id=EXCLUDED.chat_id,turn_id=EXCLUDED.turn_id,updated_at=clock_timestamp(),
       previous_value=CASE WHEN p.value IS DISTINCT FROM EXCLUDED.value THEN p.value ELSE p.previous_value END,
       previous_quote=CASE WHEN p.value IS DISTINCT FROM EXCLUDED.value THEN p.quote ELSE p.previous_quote END
     RETURNING p.*,(xmax=0) AS inserted`, [...owner(tx), randomUUID(), project, f.topic, f.value, f.source, f.kind, f.use, f.sensitive, ...where])).rows[0]!;
  return { row, created: row.inserted };
}

/** The settings page and the main Bot's user_profile_write: the same do-not-remember list as a remembered item. */
export async function savePreference(tx: StoreTransaction, body: PreferenceBody, source: "settings" | "chat" = "settings"):
  Promise<{ preference: PreferenceView; created: boolean }> {
  const topic = clean(body.topic, 100, "偏好名称");
  const value = clean(body.value, 500, "偏好内容");
  const project = clean(body.project, 200, "适用项目", true);
  const why = refusalOf(topic, value, "", source === "settings");
  if (why) fail(400, why === "private" ? KEEP_LINES.private : KEEP_LINES.secret);
  // The page's 称呼 field says kind "name"; otherwise only a topic that is the word itself is the name (never 文件名字).
  const kind = body.kind === "name" || isName(topic) ? "name" : "preference";
  // D6 A: a hit of the word list is kept, marked private (main Bot only); the page has no planner to say more.
  const { row, created } = await writeItem(tx, { kind, topic, value: kind === "name" ? nameOf(value) : value, project, use: useIn(body.use) ?? useOf(topic, value), sensitive: isPrivate(topic, value), source });
  // §7: the audit trail keeps the item's id and kind, never the owner's words.
  await appendAudit(tx, { action: created ? "memory.preference.created" : "memory.preference.updated", objectType: "preference",
    objectId: row.id, outcome: "SUCCEEDED", details: { kind, project: row.subject_project } });
  return { preference: view(row), created };
}

export async function updatePreference(tx: StoreTransaction, id: string, patch: PreferencePatch): Promise<PreferenceView> {
  const current = (await tx.query<Row>(`SELECT * FROM monitor_preferences WHERE ${scoped} AND id=$4 AND status='active' FOR UPDATE`, [...owner(tx), id])).rows[0]
    ?? fail(404, "偏好不存在或已删除。");
  const topic = patch.topic === undefined ? current.topic : clean(patch.topic, 100, "偏好名称");
  const value = patch.value === undefined ? current.value : clean(patch.value, 500, "偏好内容");
  const project = patch.project === undefined ? current.subject_project : clean(patch.project, 200, "适用项目", true);
  const use = patch.use === undefined ? current.use : useIn(patch.use) ?? fail(400, "适用范围无效。");
  const why = refusalOf(topic, value, "", true);
  if (why) fail(400, why === "private" ? KEEP_LINES.private : KEEP_LINES.secret);
  if ((await isBlockedByConstraint(tx,tx.scope,{kind:"no_store_category",project,topic,subject:current.kind})).blocked)
    fail(409,"这类信息已被限制保存，原有记录没有改动。");
  const clash = (await tx.query(`SELECT 1 FROM monitor_preferences WHERE ${scoped} AND status='active' AND subject_project=$4 AND topic=$5 AND id<>$6`,
    [...owner(tx), project, topic, id])).rowCount;
  if (clash) fail(409, "同一项目下已有同名偏好。");
  // One name per member (L1a re-check §1): an edit that makes a preference a name-like topic becomes the name, if there is none.
  const kind = current.kind === "name" || isName(topic) ? "name" : current.kind;
  if (kind === "name" && current.kind !== "name" && (await tx.query(`SELECT 1 FROM monitor_preferences WHERE ${scoped} AND status='active'
      AND kind='name'`, owner(tx))).rowCount) fail(409, "已经有称呼了，改称呼那一行就行。");
  // D5: keep the value before this change so "不对" can put it back. The page's edit is not the owner's said words.
  const row = (await tx.query<Row>(`UPDATE monitor_preferences SET version=version+1,topic=$5,value=$6,subject_project=$7,use=$8,kind=$9,sensitive=sensitive OR $10,updated_at=clock_timestamp(),
      previous_value=CASE WHEN value IS DISTINCT FROM $6 THEN value ELSE previous_value END,
      previous_quote=CASE WHEN value IS DISTINCT FROM $6 THEN quote ELSE previous_quote END,
      quote=CASE WHEN value IS DISTINCT FROM $6 THEN NULL ELSE quote END, chat_id=CASE WHEN value IS DISTINCT FROM $6 THEN NULL ELSE chat_id END,
      turn_id=CASE WHEN value IS DISTINCT FROM $6 THEN NULL ELSE turn_id END, source=CASE WHEN value IS DISTINCT FROM $6 THEN 'settings' ELSE source END
    WHERE ${scoped} AND id=$4 RETURNING *`, [...owner(tx), id, topic, kind === "name" ? nameOf(value) : value, project, use, kind, isPrivate(topic,value)])).rows[0]!;
  await appendAudit(tx, { action: "memory.preference.updated", objectType: "preference", objectId: id, outcome: "SUCCEEDED", details: { kind: row.kind, project } });
  return view(row);
}

/**
 * Put a forgotten item back (the page's 恢复, the revoke card's 撤回 of a forget): within FORGET_DAYS, and not over a
 * name or the same topic said after it (one active of each).
 */
export async function restoreForgotten(tx: StoreTransaction, id: string): Promise<Row> {
  const r = (await tx.query<Row & { expired: boolean }>(`SELECT *, forgotten_at <= clock_timestamp() - make_interval(days => $5) AS expired
    FROM monitor_preferences WHERE ${scoped} AND id=$4 AND status='forgotten' FOR UPDATE`, [...owner(tx), id, FORGET_DAYS])).rows[0]
    ?? fail(404, "没有这条忘掉的事。");
  if ((await isBlockedByConstraint(tx,tx.scope,{kind:"no_store_category",project:r.subject_project,topic:r.topic,subject:r.kind})).blocked)
    fail(409,"这类信息已被限制保存，没有恢复。");
  if (r.expired) fail(409, `忘掉已超过 ${FORGET_DAYS} 天，不能恢复了。`);
  const newer = (await tx.query(`SELECT 1 FROM monitor_preferences WHERE ${scoped} AND status='active' AND id<>$4
      AND (${r.kind === "name" ? "kind='name'" : "subject_project=$5 AND topic=$6"})`,
    r.kind === "name" ? [...owner(tx), id] : [...owner(tx), id, r.subject_project, r.topic])).rowCount;
  if (newer) fail(409, `「${labelOf(r)}」后来又记了新的，要换回原来的就先忘掉新的。`);
  const row = (await tx.query<Row>(`UPDATE monitor_preferences SET status='active',forgotten_at=NULL,updated_at=clock_timestamp(),version=version+1 WHERE ${scoped} AND id=$4 RETURNING *`,
    [...owner(tx), id])).rows[0]!;
  await appendAudit(tx, { action: "memory.preference.restored", objectType: "preference", objectId: id, outcome: "SUCCEEDED", details: { kind: row.kind } });
  return row;
}
