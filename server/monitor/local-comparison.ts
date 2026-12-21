import { createHash } from "node:crypto";
import { basename } from "node:path";
import Papa from "papaparse";
import { csvLiteral, type LocalTableFile as QuoteFile } from "./local-tables.ts";

export type ComparisonCriteria = {
  people: number;
  /** CNY yuan, at most two decimal places. All computed amounts are integer cents. */
  budget: number;
  date: string;
  preferFreeCancellation: boolean;
};
type Issue =
  | "people"
  | "date"
  | "scope"
  | "currency"
  | "tax"
  | "fees"
  | "price"
  | "conflict"
  | "missing"
  | "budget"
  | "expired";
type Row = {
  id: number;
  people: number | null;
  priceCents: number | null;
  totalCents: number | null;
  freeCancellation: boolean | null;
  freeUntil: number | null;
  validUntil: number | null;
  withinBudget: boolean | null;
  eligible: boolean;
  issues: Issue[];
  additionalBelowCents: number | null;
};
export type ComparisonFacts = {
  recommended: number[];
  previousRecommended: number[] | null;
  changed: number[];
  savingCents: number | null;
  savingAgainst: number | null;
  budgetCents: number;
  rows: Row[];
};

type Stamp = { version: string; replaces: string | null; key: string };
type Quote = Stamp & {
  vendor: string;
  date: string;
  scope: string;
  people: number | null;
  currency: string;
  price: number | null;
  fees: number | null;
  included: boolean | null;
  tax: number | null;
  until: string;
  validUntil: string;
  free: boolean | null;
  source: string;
  sha256: string;
};
type Vendor = { vendor: string; history: Stamp[]; key: string };
/** Local only. Never give the model this snapshot, filenames or the underlying materials. */
export type ComparisonSnapshot = {
  criteria: ComparisonCriteria;
  scope: string | null;
  entries: Vendor[];
  facts: ComparisonFacts;
};
type Entry = Vendor & { quote: Quote | null; sources: string; conflict: boolean; initialScope: string };
type Evidence = {
  entries: Entry[];
  criteria: ComparisonCriteria;
  scope: string | null;
  budget: number;
  asOf: string;
  now: number;
  previous?: ComparisonSnapshot | undefined;
};

const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const decode = (data: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(data);
const invalid = (): never => {
  throw new Error("报价文件无法完整核实，请检查 CSV 或 JSON 的字段、商家和版本。");
};
const maxRows = 1000;
const maxBytes = 5 * 1024 * 1024;
function field(value: unknown) {
  if (value == null) return "";
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") invalid();
  const s = String(value).trim();
  if (s.length > 512 || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/u.test(s)) invalid();
  return s;
}
function cents(value: unknown) {
  const match = /^(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/.exec(field(value));
  if (!match) return null;
  const n = Number(match[1]!.replaceAll(",", "") + (match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(n) ? n : null;
}
function date(s: string) {
  return /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
}
function instant(s: string) {
  return date(s.slice(0, 10)) &&
    /^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?(Z|[+-]((0\d|1[0-3]):[0-5]\d|14:00))$/.test(s)
    ? Date.parse(s)
    : NaN;
}
function flag(value: string) {
  if (["true", "是", "1"].includes(value)) return true;
  if (["false", "否", "0"].includes(value)) return false;
  return null;
}

// Field names belong to the file schema. Conversation text never enters this parser.
function parseQuote(record: unknown, source: string, sha256: string): Quote {
  if (!record || typeof record !== "object" || Array.isArray(record)) return invalid();
  const get = (...keys: string[]) => {
    const found = keys.filter((k) => Object.hasOwn(record, k));
    if (found.length > 1) invalid();
    return found.length ? field((record as Record<string, unknown>)[found[0]!]) : "";
  };
  const vendor = get("vendor", "商家");
  const version = get("version", "版本");
  if (!vendor || !version) invalid();
  const people = get("people", "人数");
  const currency = get("currency", "币种").toUpperCase();
  const included = get("taxIncluded", "含税", "是否含税");
  const data = {
    vendor,
    version,
    replaces: get("replaces", "替代版本") || null,
    date: get("date", "活动日期", "活动日"),
    scope: get("scope", "服务范围", "范围"),
    people: /^\d+$/.test(people) && Number.isSafeInteger(+people) && +people > 0 ? +people : null,
    currency: ["人民币", "RMB"].includes(currency) ? "CNY" : currency,
    price: cents(get("price", "价格", "报价", "原报价")),
    fees: cents(get("mandatoryFees", "其他必付费用", "必付费用")),
    included: included === "含税" ? true : included === "未含税" ? false : flag(included),
    tax: cents(get("taxAmount", "税费", "税额")),
    until: get("freeCancellationUntil", "免费取消截止", "免费取消期限"),
    validUntil: get("validUntil", "quoteValidUntil", "报价有效期"),
    free: flag(get("freeCancellation", "可免费取消")),
  };
  if (data.validUntil && !Number.isFinite(instant(data.validUntil))) invalid();
  return { ...data, source, sha256, key: hash(JSON.stringify(data)) };
}

function readQuotes(files: readonly QuoteFile[]) {
  const quotes: Quote[] = [];
  let size = 0;
  for (const { name, bytes } of files) {
    if (!bytes.length || (size += bytes.length) > 8 * 1024 * 1024) invalid();
    let records: unknown[];
    try {
      const text = decode(bytes);
      if (/\.csv$/i.test(name)) {
        const parsed = Papa.parse<string[]>(text, { delimiter: ",", skipEmptyLines: true, preview: maxRows + 2 });
        const [header, ...rows] = parsed.data;
        if (parsed.errors.length || parsed.meta.truncated || !header?.length || header.length > 100) return invalid();
        const keys = header.map(field);
        if (keys.includes("") || new Set(keys).size !== keys.length) invalid();
        records = rows.map((row) =>
          row.length === keys.length ? Object.fromEntries(keys.map((k, i) => [k, row[i]])) : invalid(),
        );
      } else if (/\.json$/i.test(name)) {
        // Use decimal source tokens so a long fractional value can't become a valid price through rounding.
        const data = JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
          typeof value === "number" ? (context?.source ?? String(value)) : value,
        );
        records = Array.isArray(data) ? data : [data];
      } else return invalid();
    } catch {
      return invalid(); // JSON parser messages may contain untrusted excerpts from the original.
    }
    if (!records.length || records.length + quotes.length > maxRows) invalid();
    const sha256 = hash(bytes);
    records.forEach((record, i) =>
      quotes.push(parseQuote(record, field(basename(name)) + " · 第" + (i + 1) + "条", sha256)),
    );
  }
  return quotes;
}

// Only explicit predecessor links within the same vendor establish a newer offer.
// Re-observing old bytes cannot roll back an already accepted replacement.
function resolve(vendor: string, inputs: Quote[], previous?: Vendor): Entry {
  const stamps = new Map(previous?.history.map((s) => [s.version, s]));
  const versions = new Map<string, Quote>();
  const blocked = (): Entry => ({
    vendor,
    history: previous?.history ?? [],
    initialScope: "",
    quote: null,
    conflict: inputs.length > 0,
    sources: inputs.map((q) => q.source + " · 版本 " + q.version).join("、"),
    key: hash(JSON.stringify(inputs.map((q) => q.key).sort())),
  });
  if (!inputs.length) return blocked();
  for (const q of inputs) {
    const { version, replaces, key } = q;
    if (stamps.has(version) && stamps.get(version)!.key !== key) return blocked();
    stamps.set(version, { version, replaces, key });
    if (!versions.has(version)) versions.set(version, q);
  }
  if (stamps.size > maxRows) return invalid();
  const replaced = new Set([...stamps.values()].map((s) => s.replaces));
  const heads = [...stamps.keys()].filter((v) => !replaced.has(v));
  const quote = heads.length === 1 ? versions.get(heads[0]!) : undefined;
  if (!quote) return blocked();
  const history: Stamp[] = [];
  let version: string | null = quote.version;
  while (version !== null) {
    const stamp = stamps.get(version);
    if (!stamp || history.length >= stamps.size) return blocked();
    history.push(stamp);
    version = stamp.replaces;
  }
  if (history.length !== stamps.size) return blocked();
  const root = versions.get(history.at(-1)!.version);
  return {
    vendor,
    history,
    quote,
    initialScope: (root ?? quote).scope,
    conflict: false,
    sources: quote.source,
    key: quote.key,
  };
}

function readEvidence(
  files: readonly QuoteFile[],
  criteria: ComparisonCriteria,
  asOf: string,
  previous?: ComparisonSnapshot,
): Evidence {
  const budget = cents(criteria.budget);
  const now = instant(asOf);
  if (
    !Number.isSafeInteger(criteria.people) ||
    criteria.people < 1 ||
    typeof criteria.budget !== "number" ||
    budget === null ||
    !date(criteria.date) ||
    typeof criteria.preferFreeCancellation !== "boolean" ||
    !Number.isFinite(now)
  )
    throw new Error("请核实活动日期、人数、预算、取消偏好和带时区的检查时间。");
  const groups = new Map<string, Quote[]>(previous?.entries.map((e) => [e.vendor, []]));
  for (const q of readQuotes(files)) {
    if (!groups.has(q.vendor)) groups.set(q.vendor, []);
    groups.get(q.vendor)!.push(q);
  }
  if (!groups.size || groups.size > maxRows) invalid();
  const entries = [...groups].map(([vendor, quotes], i) => resolve(vendor, quotes, previous?.entries[i]));
  const scopes = new Set(
    entries
      .filter((e) => e.quote?.people === criteria.people && e.quote.date === criteria.date)
      .map((e) => e.initialScope)
      .filter(Boolean),
  );
  const scope = previous?.scope ?? (scopes.size === 1 ? [...scopes][0]! : null);
  return { entries, criteria, scope, budget, asOf, now, previous };
}

function evaluate(e: Evidence, entry: Entry, i: number): Row {
  const q = entry.quote;
  const issues: Issue[] = [];
  let totalCents: number | null = null;
  let freeCancellation: boolean | null = null;
  let freeUntil: number | null = null;
  let validUntil: number | null = null;
  if (!q) issues.push(entry.conflict ? "conflict" : "missing");
  else {
    if (q.people !== e.criteria.people) issues.push("people");
    if (q.date !== e.criteria.date) issues.push("date");
    if (q.scope !== e.scope) issues.push("scope");
    if (q.currency !== "CNY") issues.push("currency");
    const tax = q.included === true ? 0 : q.included === false ? q.tax : null;
    if (tax === null) issues.push("tax");
    if (q.fees === null) issues.push("fees");
    if (q.price === null) issues.push("price");
    if (q.currency === "CNY" && q.price !== null && tax !== null && q.fees !== null) {
      totalCents = q.price + tax + q.fees;
      if (!Number.isSafeInteger(totalCents)) invalid();
      if (totalCents > e.budget) issues.push("budget");
    }
    const deadline = instant(q.until);
    if (Number.isFinite(deadline) && q.free !== false) {
      freeUntil = deadline;
      freeCancellation = deadline > e.now;
    } else if (!q.until) freeCancellation = q.free;
    if (q.validUntil) {
      const offerUntil = instant(q.validUntil);
      if (!Number.isFinite(offerUntil)) invalid();
      validUntil = offerUntil;
      if (offerUntil <= e.now) issues.push("expired");
    }
  }
  return {
    id: i + 1,
    people: q?.people ?? null,
    priceCents: q?.currency === "CNY" ? q.price : null,
    totalCents,
    freeCancellation,
    freeUntil,
    validUntil,
    issues,
    eligible: !issues.length,
    withinBudget: totalCents === null ? null : totalCents <= e.budget,
    additionalBelowCents: null,
  };
}

function summarize(e: Evidence, rows: Row[], best: Row[], runnerUp?: Row): ComparisonFacts {
  const winner = best[0];
  if (winner) {
    for (const row of rows) {
      if (
        row.priceCents !== null &&
        row.priceCents < winner.totalCents! &&
        row.issues.length &&
        row.issues.every((i) => i === "tax" || i === "fees") &&
        (!e.criteria.preferFreeCancellation ||
          (row.freeCancellation === winner.freeCancellation &&
            row.freeCancellation !== null &&
            row.freeUntil === winner.freeUntil))
      ) {
        const q = e.entries[row.id - 1]!.quote!;
        const threshold =
          winner.totalCents! - row.priceCents - (q.fees ?? 0) - (q.included === false ? (q.tax ?? 0) : 0);
        if (threshold > 0) row.additionalBelowCents = threshold;
      }
    }
  }
  const saving =
    best.length === 1 && runnerUp && runnerUp.totalCents! > winner!.totalCents!
      ? runnerUp.totalCents! - winner!.totalCents!
      : null;
  const previous = e.previous;
  return {
    recommended: best.map((r) => r.id),
    previousRecommended: previous?.facts.recommended ?? null,
    changed: previous
      ? rows
          .filter(
            (r, i) =>
              previous.entries[i]?.key !== e.entries[i]!.key ||
              previous.facts.rows[i]?.freeCancellation !== r.freeCancellation ||
              previous.facts.rows[i]?.eligible !== r.eligible,
          )
          .map((r) => r.id)
      : [],
    savingCents: saving,
    savingAgainst: saving === null ? null : runnerUp!.id,
    budgetCents: e.budget,
    rows,
  };
}

const money = (value: number | null | undefined) =>
  value == null ? "未知" : Math.trunc(value / 100) + "." + String(value % 100).padStart(2, "0");
const reasons: Record<Issue, string> = {
  people: "人数不符或未知",
  date: "日期不符或未知",
  scope: "服务范围不符或未知",
  currency: "人民币口径未核实",
  tax: "税费未知",
  fees: "其他必付费用未知",
  price: "原报价未知",
  conflict: "版本关系或内容冲突，待核实",
  missing: "本次未见报价",
  budget: "超预算",
  expired: "报价已过有效期",
};
function table(e: Evidence, facts: ComparisonFacts): string[][] {
  const { criteria, entries, previous } = e;
  const names = (ids: number[]) => ids.map((id) => entries[id - 1]!.vendor).join("、");
  const decision = (ids: number[]) =>
    ids.length === 0 ? "暂无已核实的合格选项" : (ids.length > 1 ? "并列 " : "建议选 ") + names(ids);
  const header = [
    "商家",
    "人数",
    "活动日期",
    "服务范围",
    "币种",
    "原报价",
    "税费",
    "其他必付费用",
    "含税必付总价",
    "免费取消截止",
    "预算内",
    "比较结果",
    "来源",
    "版本",
    "替代版本",
    "原件摘要 SHA-256",
  ];
  const lines: string[][] = [
    ["场地报价对比", decision(facts.recommended), "截至", e.asOf],
    [
      "比较口径",
      criteria.date,
      criteria.people + " 人",
      e.scope || "服务范围待核实",
      "人民币含税必付总价不超过 " + money(e.budget) + " 元",
      criteria.preferFreeCancellation ? "本次先看可免费取消，再比较总价，低价优先" : "本次按总价比较，低价优先",
    ],
  ];
  if (facts.savingCents !== null)
    lines.push(["差价", "比" + names([facts.savingAgainst!]) + "省 " + money(facts.savingCents) + " 元"]);
  if (previous) {
    lines.push(["上版", decision(previous.facts.recommended), "预算 " + money(previous.facts.budgetCents) + " 元"]);
    for (const id of facts.changed) {
      const old = previous.facts.rows[id - 1];
      const current = facts.rows[id - 1]!;
      lines.push([
        "本次变化",
        names([id]),
        old ? "原报价 " + money(old.priceCents) + " 元" : "新增报价",
        "含税必付总价 " + money(old?.totalCents) + " → " + money(current.totalCents) + " 元",
        "版本 " +
          (previous.entries[id - 1]?.history[0]?.version ?? "未知") +
          " → " +
          (entries[id - 1]!.quote?.version ?? "未知"),
      ]);
    }
  }
  for (const row of facts.rows) {
    if (row.additionalBelowCents !== null)
      lines.push([
        "价格临界点",
        names([row.id]),
        "其他条件相同时，尚未核实的费用低于 " + money(row.additionalBelowCents) + " 元才更便宜，等于时同价",
      ]);
  }
  lines.push(header);
  facts.rows.forEach((row, i) => {
    const { vendor, quote: q, sources } = entries[i]!;
    const result = row.issues.length
      ? row.issues.map((x) => reasons[x]).join("、")
      : facts.recommended.includes(row.id)
        ? facts.recommended.length > 1
          ? "并列"
          : "推荐"
        : "合格";
    const cancel =
      row.freeUntil !== null
        ? q!.until + (row.freeCancellation ? "" : "（已过期）")
        : row.freeCancellation === null
          ? "未知"
          : row.freeCancellation
            ? "可免费取消，期限未知"
            : "不可免费取消";
    lines.push([
      vendor,
      String(row.people ?? "未知"),
      q?.date || "未知",
      q?.scope || "未知",
      q?.currency || "未知",
      money(q?.price),
      q?.included ? "已含" : q?.included === false ? "另付 " + money(q.tax) : "未知",
      money(q?.fees),
      money(row.totalCents),
      cancel,
      row.withinBudget === null ? "未知" : row.withinBudget ? "是" : "否",
      result,
      sources || "未知",
      q?.version || "未知",
      q?.replaces || "无",
      q?.sha256 || "未知",
    ]);
  });
  return lines.map((line) => [...line, ...Array<string>(header.length - line.length).fill("")]);
}

/** Supply the same task's last accepted snapshot to preserve identity and compare revisions. */
export function compareLocalQuotes(
  files: readonly QuoteFile[],
  criteria: ComparisonCriteria,
  asOf: string,
  previous?: ComparisonSnapshot,
) {
  const e = readEvidence(files, criteria, asOf, previous);
  const rows = e.entries.map((entry, i) => evaluate(e, entry, i));
  const priority = (r: Row) => +(criteria.preferFreeCancellation && r.freeCancellation === true);
  const ranked = rows
    .filter((r) => r.eligible)
    .sort((a, b) => priority(b) - priority(a) || a.totalCents! - b.totalCents!);
  const best = ranked.filter((r) => priority(r) === priority(ranked[0]!) && r.totalCents === ranked[0]!.totalCents);
  // Preferring cancellation can cost more than a non-refundable option. Compare
  // the winner to the lowest eligible alternative before reporting any saving.
  const alternative = ranked.slice(1).sort((a, b) => a.totalCents! - b.totalCents! || a.id - b.id)[0];
  const facts = summarize(e, rows, best, alternative);
  const unverified = rows.filter((r) => r.issues.includes("conflict") || !e.scope).map((r) => r.id);
  // "Received" includes over-budget offers. A quote for a different event is still pending.
  const missingTax = rows
    .filter((r) => !unverified.includes(r.id) && r.issues.some((x) => x !== "budget" && x !== "expired"))
    .map((r) => r.id);
  const entries = e.entries.map(({ vendor, history, key }) => ({ vendor, history, key }));
  const snapshot: ComparisonSnapshot = { criteria: { ...criteria }, scope: e.scope, entries, facts };
  const digest = hash(
    JSON.stringify([
      criteria.people,
      criteria.date,
      e.budget,
      criteria.preferFreeCancellation,
      e.scope,
      entries.map((x) => [x.vendor, x.key]),
      rows,
    ]),
  );
  const bytes = Buffer.from("\ufeff" + Papa.unparse(table(e, facts).map((line) => line.map(csvLiteral))));
  if (bytes.length > maxBytes) invalid();
  return { facts, snapshot, digest, missingTax, unverified, vendors: entries.map((e) => e.vendor), bytes };
}

/**
 * The caller reopens both approved input files and the written CSV. Never accept the
 * producer's digest, ranks or totals as evidence. Re-read the source versions, check
 * every cell and independently compute the integer sum, shortlist and price gap.
 */
export function verifyLocalComparison(
  files: readonly QuoteFile[],
  criteria: ComparisonCriteria,
  asOf: string,
  bytes: Buffer,
  previous?: ComparisonSnapshot,
): boolean {
  try {
    if (!bytes.length || bytes.length > maxBytes) return false;
    const e = readEvidence(files, criteria, asOf, previous);
    const parsed = Papa.parse<string[]>(decode(bytes), { delimiter: ",", preview: e.entries.length * 3 + 10 });
    if (parsed.errors.length || parsed.meta.truncated) return false;
    const rows = e.entries.map((entry, i) => evaluate(e, entry, i));
    const body = parsed.data.slice(-rows.length);
    for (const [i, { quote: q }] of e.entries.entries()) {
      const row = rows[i]!;
      const tax = q?.included ? 0 : q?.included === false ? q.tax : null;
      const total =
        q && q.currency === "CNY" && q.price !== null && q.fees !== null && tax !== null
          ? BigInt(q.price) + BigInt(q.fees) + BigInt(tax)
          : null;
      const under = total !== null && total <= BigInt(e.budget);
      const offerUntil = q?.validUntil ? instant(q.validUntil) : null;
      const notExpired = offerUntil === null || (Number.isFinite(offerUntil) && offerUntil > e.now);
      const eligible =
        under && notExpired && q?.date === criteria.date && q.people === criteria.people && q.scope === e.scope;
      if (
        body[i]?.[1] !== String(q?.people ?? "未知") ||
        body[i]?.[8] !== money(total === null ? null : Number(total)) ||
        body[i]?.[10] !== (total === null ? "未知" : under ? "是" : "否") ||
        eligible !== row.eligible
      )
        return false;
    }
    const candidates = rows.filter((r) => r.eligible);
    const free = candidates.filter((r) => r.freeCancellation);
    const pool = criteria.preferFreeCancellation && free.length ? free : candidates;
    const lowest = Math.min(...pool.map((r) => r.totalCents!));
    const best = pool.filter((r) => r.totalCents === lowest);
    const others = candidates.filter((r) => !best.includes(r));
    const second = Math.min(...others.map((r) => r.totalCents!));
    const facts = summarize(e, rows, best);
    if (best.length === 1 && second > lowest && Number.isFinite(second)) {
      facts.savingCents = second - lowest;
      facts.savingAgainst = others.find((r) => r.totalCents === second)!.id;
      if (!parsed.data[2]?.[1]?.endsWith("省 " + money(second - lowest) + " 元")) return false;
    }
    const expected = table(e, facts);
    return (
      expected.length === parsed.data.length &&
      expected.every(
        (line, i) =>
          line.length === parsed.data[i]!.length && line.every((cell, n) => parsed.data[i]![n] === csvLiteral(cell)),
      )
    );
  } catch {
    return false;
  }
}

export interface ExpiringWinningOfferAlert {
  shouldWarnEarly: boolean;
  expiringWinnerIds: number[];
  expiringVendors: string[];
  earliestValidUntil: string | null;
  savingCents: number | null;
  scheduledDeliveryAt: string;
  now: string;
}

function parseOfferInstant(value: string | Date, label: string): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) throw new Error(`无效的${label}时间。`);
    return ms;
  }
  const ms = instant(value);
  if (!Number.isFinite(ms)) throw new Error(`${label}必须包含完整日期、时间和时区。`);
  return ms;
}

/**
 * OPT-05: Detects when a winning eligible quote's offer validity expires strictly
 * between `now` and `scheduledDeliveryAt`, so the assistant can warn early instead
 * of waiting until scheduled delivery when the offer would already be expired.
 */
export function detectExpiringWinningOffer(
  comparison: { facts: ComparisonFacts; vendors?: readonly string[] },
  scheduledDeliveryAt: string | Date,
  now: string | Date,
): ExpiringWinningOfferAlert {
  const deliveryMs = parseOfferInstant(scheduledDeliveryAt, "计划交付时间");
  const nowMs = parseOfferInstant(now, "当前时间");
  const recommendedSet = new Set(comparison.facts.recommended);
  const expiring = comparison.facts.rows.filter(
    (row) =>
      recommendedSet.has(row.id) &&
      row.eligible &&
      row.validUntil !== null &&
      row.validUntil > nowMs &&
      row.validUntil < deliveryMs,
  );

  const earliestMs = expiring.length > 0 ? Math.min(...expiring.map((r) => r.validUntil!)) : null;
  const expiringWinnerIds = expiring.map((r) => r.id);
  const expiringVendors = expiringWinnerIds
    .map((id) => comparison.vendors?.[id - 1])
    .filter((v): v is string => Boolean(v));

  return {
    shouldWarnEarly: expiring.length > 0,
    expiringWinnerIds,
    expiringVendors,
    earliestValidUntil: earliestMs !== null ? new Date(earliestMs).toISOString() : null,
    savingCents: comparison.facts.savingCents,
    scheduledDeliveryAt: new Date(deliveryMs).toISOString(),
    now: new Date(nowMs).toISOString(),
  };
}
