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
// D6, third re-check: a private item is what the planner's tag says (MemoryItem.sensitive, by meaning: 健康, 家庭, 钱, or
// 无). These words are only the backstop for an item with no tag (the settings page, an old call), and then a hit is
// refused: the page would rather refuse a work note that names an illness (手术室排班表) than keep a private one. No word
// lets an item through any more (the 表 of 表哥 did). By kind: illness, treatment and long-term conditions; marriage,
// partners, children and relatives, pregnancy and birth; losing a job, debts and the owner's own pay.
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
// A name is what follows the last word that brings it in (叫我, 称我为, 被称为, 管我叫, 叫他…), whatever subject or
// modal comes before (主人, 用户, 你可以, 让我); a note in brackets and a closing 吧 / 就好 are not part of it.
export const NAME_NOTE_SOURCE = "[（(][^）)]*[）)]";
export const NAME_INTRO_SOURCE = "^.*(?:称呼主人为|称呼我为|被称呼为|称呼为|被称为|称我为|称为|称作|叫做|叫作|管我叫|叫主人|叫我|叫他|叫她|喊我|名字是|名字叫|我是|称呼|叫)[:：\\s]*";
export const NAME_TAIL_SOURCE = "(?:吧|就行|就好|就可以|啦|呀|哦|啊|嘛)?[。．.!！~～\\s]*$";
const NAME_QUOTED = /[「“"『]([^」”"』]+)[」”"』]/;
const NAME_NOTE = new RegExp(NAME_NOTE_SOURCE, "g"), NAME_INTRO = new RegExp(NAME_INTRO_SOURCE), NAME_TAIL = new RegExp(NAME_TAIL_SOURCE);
export function nameOf(value: string): string {
  const said = value.trim();
  return (said.match(NAME_QUOTED)?.[1] ?? said.replace(NAME_NOTE, "").replace(NAME_INTRO, "").replace(NAME_TAIL, "")).trim() || said;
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
 * D6 (待主人定): what a private item (health, family, money) is. "main-only" (A): kept, marked sensitive, and only the
 * main Bot sees it, never a sub-Bot's brief or a proxy answer. "refuse" (B): not kept, with one line why. B until the
 * owner decides (conductor, L1a); when they do, this is the one line to change.
 */
export const PRIVATE_ITEMS: "main-only" | "refuse" = "refuse";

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
// L1a third re-check §2.3: a contact is known by its shape (a mobile or landline number, an email, a street address with
// its 路/街/号/弄 or 小区/栋/室), whoever it belongs to. It is kept only when it is clearly the owner's: said with 我的, 本人,
// 我家, 我住在…, or a use of the owner's own (发票, 报销, 收货, 收件, 快递, 公司, 工作, 常用, 备用… just before the kind of
// contact). Each contact is judged by the words from the sentence start (or the contact before it) up to its end; anything
// else is someone else's (别人的数据) or unsure, and is refused.
const CONTACT_SHAPES = new RegExp([
  "(?<!\\d)(?:\\+?86[ -]?)?1[3-9]\\d[ -]?\\d{4}[ -]?\\d{4}(?!\\d)",
  "(?<!\\d)0\\d{2,3}[- ]\\d{7,8}(?!\\d)",
  "[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+",
  "[\\u4e00-\\u9fa5]{2,}(?:路|街|大道|大街|巷|弄|胡同)\\s*\\d+\\s*(?:号|弄)",
  "[\\u4e00-\\u9fa5]{2,}(?:小区|花园|公寓|大厦|苑|村)\\s*\\d+\\s*(?:栋|幢|号楼|单元|室|号)",
  "\\d+\\s*(?:栋|幢|号楼)\\s*\\d+\\s*(?:单元|室)",
].join("|"), "g");
const THE_OWNERS = /(?:我|本人|自己)(?:的)?(?:手机|电话|号码|号|邮箱|地址|住址|微信)|我家|(?:我|本人)(?:住在|住|家住|家在)|(?:寄|送|发)(?:到|给)我|(?:发票|报销|收货|收件|快递|邮寄|寄件|发件|公司|单位|办公室?|工作|常用|备用|默认|通知)(?:的)?(?:手机|电话|号码|邮箱|地址|住址)/;
const SENTENCE_END = /[。！？!?\n；;]/g;
function strangersContact(said: string): boolean {
  let from = 0;
  for (const m of said.matchAll(CONTACT_SHAPES)) {
    const ends = [...said.slice(0, m.index).matchAll(SENTENCE_END)];
    const start = Math.max(from, ends.length ? ends.at(-1)!.index! + 1 : 0);
    if (!THE_OWNERS.test(said.slice(start, m.index + m[0].length))) return true;
    from = m.index + m[0].length;
  }
  return false;
}
// Not a standing wish (the owner's words only): a guess, a question, this one time.
const GUESS = /假如|假设|如果我是|要是我是|假装|比如说?我是|万一我是/;
const QUESTION_END = /[?？]\s*$|[吗呢][。!！~\s]*$/;
const POLITE_END = /(?:好吗|行吗|可以吗|好不好|行不行|可不可以|成吗)[?？。!！~\s]*$/;
const STANDING = /记住|记得|记下|记着|叫我|称呼我|喊我|称我|以后|今后|往后|从今|开始|每次|一直|一律|总是|永远|别再|不要再|不再|都|我不吃|我叫(?!什么)|我姓|我在?关注/;
const ASKS = /什么|谁|哪|几[个次条]|多少/;
const ONCE = /这次|这一次|本次|这回|这一回|今天|今晚|明天|刚才|这份/;
const LASTING = /以后|今后|往后|每次|一直|一律|从今|开始|总是|永远|都/;

/**
 * The do-not-remember list over one item; the owner's words (quote) also decide a guess, a question and a one-off.
 * A contact is judged on the owner's words when there are some, else on the page's 「topic：value」. tag: the planner's
 * reading (D6): one of the three kinds is refused under B, 无 is kept whatever words it has; no tag, the backstop decides.
 */
export function refusalOf(topic: string, value: string, quote = "", _onPage = false, tag?: Sensitivity): Refusal | undefined {
  const all = [topic, value, quote].join("\n");
  if (SECRET.test(all) || secretNumber(all)) return "secret";
  // A contact in the value that the owner's words do not carry is not theirs to vouch for: refused.
  if (strangersContact(quote || `${topic}：${value}`) || (quote && [...value.matchAll(CONTACT_SHAPES)].some(m => !quote.includes(m[0])))) return "contact";
  if (PRIVATE_ITEMS === "refuse" && (tag ? tag !== "无" : privateWords(topic, value + " " + quote))) return "private";
  if (!quote) return undefined;
  if (GUESS.test(quote)) return "guess";
  if (QUESTION_END.test(quote) && !POLITE_END.test(quote) && (!STANDING.test(quote) || ASKS.test(quote))) return "question";
  if (ONCE.test(quote) && !LASTING.test(quote)) return "once";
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
  const rows = await tx.query<Row>(`SELECT * FROM monitor_preferences p WHERE ${scoped} AND p.status='active' AND subject_project IN ('',$4)
      AND NOT (p.subject_project='' AND $4<>'' AND EXISTS (SELECT 1 FROM monitor_preferences o WHERE o.organization_id=p.organization_id
        AND o.project_id=p.project_id AND o.user_id=p.user_id AND o.subject_project=$4 AND o.topic=p.topic AND o.status='active'))
    ORDER BY subject_project DESC,topic LIMIT 200`, [...owner(tx), project]);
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
export async function writeItem(tx: StoreTransaction, given: Fields): Promise<{ row: Row; created: boolean; before?: string }> {
  // A name is kept as the name itself (王总, not 主人叫王总), so every reader says it the same way.
  const f = given.kind === "name" ? { ...given, value: nameOf(given.value) } : given;
  const project = f.kind === "name" ? "" : f.project;
  const old = (await tx.query<Row>(`SELECT * FROM monitor_preferences WHERE ${scoped} AND status='active' AND
      ${f.kind === "name" ? "kind='name'" : "subject_project=$4 AND topic=$5"} FOR UPDATE`,
    f.kind === "name" ? owner(tx) : [...owner(tx), project, f.topic])).rows[0];
  const where = [f.quote ?? null, f.chatId ?? null, f.turnId ?? null];
  if (old) {
    const row = (await tx.query<Row>(`UPDATE monitor_preferences SET value=$5,quote=$6,chat_id=$7,turn_id=$8,source=$9,use=$10,sensitive=$11,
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
     DO UPDATE SET value=EXCLUDED.value,source=EXCLUDED.source,use=EXCLUDED.use,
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
  const { row, created } = await writeItem(tx, { kind, topic, value, project, use: useIn(body.use) ?? useOf(topic, value), sensitive: isPrivate(topic, value), source });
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
  const clash = (await tx.query(`SELECT 1 FROM monitor_preferences WHERE ${scoped} AND status='active' AND subject_project=$4 AND topic=$5 AND id<>$6`,
    [...owner(tx), project, topic, id])).rowCount;
  if (clash) fail(409, "同一项目下已有同名偏好。");
  // One name per member (L1a re-check §1): an edit that makes a preference a name-like topic becomes the name, if there is none.
  const kind = current.kind === "name" || isName(topic) ? "name" : current.kind;
  if (kind === "name" && current.kind !== "name" && (await tx.query(`SELECT 1 FROM monitor_preferences WHERE ${scoped} AND status='active'
      AND kind='name'`, owner(tx))).rowCount) fail(409, "已经有称呼了，改称呼那一行就行。");
  // D5: keep the value before this change so "不对" can put it back. The page's edit is not the owner's said words.
  const row = (await tx.query<Row>(`UPDATE monitor_preferences SET topic=$5,value=$6,subject_project=$7,use=$8,kind=$9,updated_at=clock_timestamp(),
      previous_value=CASE WHEN value IS DISTINCT FROM $6 THEN value ELSE previous_value END,
      previous_quote=CASE WHEN value IS DISTINCT FROM $6 THEN quote ELSE previous_quote END,
      quote=CASE WHEN value IS DISTINCT FROM $6 THEN NULL ELSE quote END, chat_id=CASE WHEN value IS DISTINCT FROM $6 THEN NULL ELSE chat_id END,
      turn_id=CASE WHEN value IS DISTINCT FROM $6 THEN NULL ELSE turn_id END, source=CASE WHEN value IS DISTINCT FROM $6 THEN 'settings' ELSE source END
    WHERE ${scoped} AND id=$4 RETURNING *`, [...owner(tx), id, topic, kind === "name" ? nameOf(value) : value, project, use, kind])).rows[0]!;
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
  if (r.expired) fail(409, `忘掉已超过 ${FORGET_DAYS} 天，不能恢复了。`);
  const newer = (await tx.query(`SELECT 1 FROM monitor_preferences WHERE ${scoped} AND status='active' AND id<>$4
      AND (${r.kind === "name" ? "kind='name'" : "subject_project=$5 AND topic=$6"})`,
    r.kind === "name" ? [...owner(tx), id] : [...owner(tx), id, r.subject_project, r.topic])).rowCount;
  if (newer) fail(409, `「${labelOf(r)}」后来又记了新的，要换回原来的就先忘掉新的。`);
  const row = (await tx.query<Row>(`UPDATE monitor_preferences SET status='active',forgotten_at=NULL WHERE ${scoped} AND id=$4 RETURNING *`,
    [...owner(tx), id])).rows[0]!;
  await appendAudit(tx, { action: "memory.preference.restored", objectType: "preference", objectId: id, outcome: "SUCCEEDED", details: { kind: row.kind } });
  return row;
}
