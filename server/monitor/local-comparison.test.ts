import { describe, expect, it } from "vitest";
import Papa from "papaparse";
import { compareLocalQuotes, detectExpiringWinningOffer, verifyLocalComparison } from "./local-comparison.ts";

const criteria = { people: 20, budget: 5000, date: "2026-12-11", preferFreeCancellation: true };
const first = "2026-12-09T14:30:00+08:00";
const next = "2026-12-09T15:30:00+08:00";
const quote = {
  vendor: "甲",
  scope: "场地、茶歇",
  date: criteria.date,
  people: 20,
  currency: "CNY",
  price: 4800,
  taxIncluded: true,
  mandatoryFees: 0,
  freeCancellationUntil: "2026-12-10T18:00:00+08:00",
  version: "1",
  replaces: null,
};
const pending = { ...quote, vendor: "乙", price: 4500, taxIncluded: null };
const revised = { ...quote, vendor: "乙", price: 4650, version: "2", replaces: "1" };
const json = (q: unknown, name = "报价.json") => ({ name, bytes: Buffer.from(JSON.stringify(q)) });
const csv = {
  name: "甲.csv",
  bytes: Buffer.from(
    "\ufeff商家,服务范围,活动日期,人数,币种,报价,含税,其他必付费用,免费取消截止,版本\r\n" +
      '甲,场地、茶歇,2026-12-11,20,人民币,"4,800.00",是,0,2026-12-10T18:00:00+08:00,1\r\n',
  ),
};
const files = [csv, json(pending)];
const updated = [...files, json(revised, "补价.json")];

describe("本地报价的有效证据和整分比较", () => {
  it("不能把未说明税费的标价用作含税总价，费用临界值只用于比较假设", () => {
    const result = compareLocalQuotes(files, criteria, first);
    expect(result.facts.recommended).toEqual([1]);
    expect(result.facts.rows[1]).toMatchObject({
      priceCents: 450000,
      totalCents: null,
      withinBudget: null,
      issues: ["tax"],
    });
    expect(result.missingTax).toEqual([2]);
    expect(result.bytes.toString()).toContain("300.00");
    expect(result.bytes.toString()).toContain("未知");
    expect(JSON.stringify(result.facts)).not.toMatch(/甲|乙|报价|茶歇|\.csv|\.json/);
    expect(verifyLocalComparison(files, criteria, first, result.bytes)).toBe(true);
  });

  it("明确替代后按同一口径比较，保留旧版与原件，重复检查不重新交付", () => {
    const inputs = updated.map((f) => Buffer.from(f.bytes));
    const before = compareLocalQuotes(files, criteria, first);
    const previous = JSON.parse(JSON.stringify(before.snapshot));
    const result = compareLocalQuotes(updated, criteria, next, previous);
    expect(result.facts).toMatchObject({
      recommended: [2],
      previousRecommended: [1],
      changed: [2],
      savingCents: 15000,
    });
    expect(result.missingTax).toEqual([]);
    expect(result.unverified).toEqual([]);
    const text = result.bytes.toString();
    expect(text).toContain("150.00");
    expect(text).toContain("4650.00");
    expect(text).toContain("补价.json");
    expect(text).toContain("2026-12-10T18:00:00+08:00");
    expect(text).toContain(next);
    expect(text).toContain("4500.00");
    expect(before.bytes.toString()).not.toContain("4650.00");
    expect(previous).toEqual(before.snapshot);
    expect(updated.map((f) => f.bytes)).toEqual(inputs);
    const repeat = compareLocalQuotes(
      [...updated.toReversed(), json(revised, "副本.json")],
      criteria,
      "2026-12-09T15:45:00+08:00",
      result.snapshot,
    );
    expect(repeat.digest).toBe(result.digest);
    expect(repeat.facts.changed).toEqual([]);
    expect(compareLocalQuotes([csv, updated[2]!], criteria, next, previous).facts.recommended).toEqual([2]);
  });

  it("改预算重算，未收到时无合格选项，已收到超预算报价不再提醒缺价", () => {
    const before = compareLocalQuotes(files, criteria, first);
    const cheaper = { ...criteria, budget: 4700 };
    const interim = compareLocalQuotes(files, cheaper, next, before.snapshot);
    expect(interim.facts.recommended).toEqual([]);
    expect(interim.facts.rows[0]?.withinBudget).toBe(false);
    expect(interim.digest).not.toBe(before.digest);
    expect(compareLocalQuotes(updated, cheaper, next, interim.snapshot).facts.recommended).toEqual([2]);
    const expensive = compareLocalQuotes(
      [...files, json({ ...revised, price: 5100 })],
      criteria,
      next,
      before.snapshot,
    );
    expect(expensive.facts.recommended).toEqual([1]);
    expect(expensive.facts.rows[1]).toMatchObject({ totalCents: 510000, withinBudget: false, issues: ["budget"] });
    expect(expensive.missingTax).toEqual([]);
    expect(expensive.digest).not.toBe(before.digest);
  });

  it.each([
    [{ people: 18 }, "people"],
    [{ date: "2026-12-12" }, "date"],
    [{ scope: "仅场地" }, "scope"],
    [{ currency: "USD" }, "currency"],
    [{ taxIncluded: false }, "tax"],
    [{ mandatoryFees: null }, "fees"],
    [{ mandatoryFees: undefined }, "fees"],
    [{ price: "4650.001" }, "price"],
    [{ price: -5 }, "price"],
  ] as const)("不符合条件或缺少依据 %j 时仍要等有效报价", (delta, issue) => {
    const before = compareLocalQuotes(files, criteria, first);
    const source = [...files, json({ ...revised, ...delta })];
    const result = compareLocalQuotes(source, criteria, next, before.snapshot);
    expect(result.facts.recommended).toEqual([1]);
    expect(result.facts.savingCents).toBeNull();
    expect(result.facts.rows[1]?.issues).toContain(issue);
    expect(result.missingTax).toEqual([2]);
    expect(verifyLocalComparison(source, criteria, next, result.bytes, before.snapshot)).toBe(true);
  });

  it("整分累计税费与必付费用，边界同价并列，超出一分即超预算", () => {
    const other = { ...pending, price: "4499.98", taxIncluded: false, taxAmount: "300.01", mandatoryFees: "0.01" };
    const tie = compareLocalQuotes([json([quote, other])], criteria, first);
    expect(tie.facts.recommended).toEqual([1, 2]);
    expect(tie.facts.savingCents).toBeNull();
    expect(tie.bytes.toString()).toContain("并列");
    for (const [fee, withinBudget] of [
      ["200.01", true],
      ["200.02", false],
    ] as const) {
      const source = [json([quote, { ...other, mandatoryFees: fee }])];
      const result = compareLocalQuotes(source, criteria, first);
      expect(result.facts.rows[1]).toMatchObject({ totalCents: withinBudget ? 500000 : 500001, withinBudget });
      expect(verifyLocalComparison(source, criteria, first, result.bytes)).toBe(true);
    }
  });

  it("取消偏好优先于低价且按检查时刻判断，未证实的期限不作免费取消承诺", () => {
    const source = [
      json([
        { ...quote, freeCancellationUntil: "2026-12-09T07:00:00Z" },
        { ...quote, vendor: "丙", price: 4200, freeCancellationUntil: null },
      ]),
    ];
    const a = compareLocalQuotes(source, criteria, first);
    expect(a.facts.recommended).toEqual([1]);
    expect(a.facts.rows[1]?.freeCancellation).toBeNull();
    expect(a.facts.savingCents).toBeNull();
    expect(compareLocalQuotes(source, { ...criteria, preferFreeCancellation: false }, first).facts.recommended).toEqual(
      [2],
    );
    const b = compareLocalQuotes(source, criteria, next, a.snapshot);
    expect(b.facts.recommended).toEqual([2]);
    expect(b.facts.rows[0]?.freeCancellation).toBe(false);
    expect(b.digest).not.toBe(a.digest);
  });

  it("首次没有共同服务范围时不靠文件先后猜测", () => {
    const result = compareLocalQuotes([json([quote, { ...pending, scope: "其他" }])], criteria, first);
    expect(result.facts.recommended).toEqual([]);
    expect(result.unverified).toEqual([1, 2]);
  });

  it("可取消优先时，若另有更便宜的不可取消方案，不将推荐说成省钱", () => {
    const source = [
      json([
        quote,
        { ...quote, vendor: "乙", price: 4950 },
        { ...quote, vendor: "丙", price: 3999, freeCancellationUntil: null, freeCancellation: false },
      ]),
    ];
    const result = compareLocalQuotes(source, criteria, first);
    expect(result.facts.recommended).toEqual([1]);
    expect(result.facts.savingCents).toBeNull();
    expect(verifyLocalComparison(source, criteria, first, result.bytes)).toBe(true);
  });

  it("未核实费用的临界值先扣除已知必付额，不能补出负数费用", () => {
    for (const [mandatoryFees, threshold] of [
      [150, 15000],
      [301, null],
    ] as const) {
      const source = [json([quote, { ...pending, mandatoryFees }])];
      const result = compareLocalQuotes(source, criteria, first);
      expect(result.facts.rows[1]?.additionalBelowCents).toBe(threshold);
      expect(verifyLocalComparison(source, criteria, first, result.bytes)).toBe(true);
    }
  });

  it("版本冲突、分叉、断链、成环都不能当成未收到或采用任一低价", () => {
    for (const evidence of [
      [revised, { ...revised, price: 4100 }],
      [revised, { ...revised, version: "3" }],
      [{ ...revised, replaces: null }],
      [{ ...revised, replaces: "X" }],
      [
        { ...revised, replaces: "3" },
        { ...revised, version: "3", replaces: "2" },
      ],
    ]) {
      const source = [...files, json(evidence)];
      const result = compareLocalQuotes(source, criteria, next);
      expect(result.facts.recommended).toEqual([1]);
      expect(result.unverified).toEqual([2]);
      expect(result.missingTax).toEqual([]);
      expect(result.facts.rows[1]?.issues).toContain("conflict");
    }
    const before = compareLocalQuotes(files, criteria, first);
    const changed = compareLocalQuotes(
      [csv, json({ ...pending, price: 4100, taxIncluded: true })],
      criteria,
      next,
      before.snapshot,
    );
    expect(changed.unverified).toEqual([2]);
  });

  it("读不完整或要求不合法时拒绝出结论，文件名和字段不能向 CSV 注入公式", () => {
    for (const file of [
      { name: "a.csv", bytes: Buffer.from("商家,人数\n甲,20,30") },
      { name: "a.csv", bytes: Buffer.from("商家,人数,人数\n甲,20,30") },
      { name: "a.json", bytes: Buffer.from('{"vendor":') },
      { name: "a.json", bytes: Buffer.from([0xc3, 0x28]) },
      json({}),
      json([]),
    ])
      expect(() => compareLocalQuotes([...files, file], criteria, first)).toThrow();
    expect(() => compareLocalQuotes(files, { ...criteria, budget: 1.001 }, first)).toThrow();
    expect(() => compareLocalQuotes(files, { ...criteria, date: "2026-02-29" }, first)).toThrow();
    expect(() => compareLocalQuotes(files, criteria, "2026-12-09T14:30:00")).toThrow();
    const source = [
      json(
        [{ ...quote, vendor: "=1+1" }, pending, { ...quote, vendor: "'=1+1" }, { ...quote, vendor: "＝1+1" }],
        "@test.json",
      ),
    ];
    const result = compareLocalQuotes(source, criteria, first);
    const rows = Papa.parse<string[]>(result.bytes.toString(), { delimiter: "," }).data;
    expect(rows.flat().some((cell) => /^[=+@＝＋＠－-]/.test(cell.trim()))).toBe(false);
    expect(new Set(rows.slice(-4).map((row) => row[0])).size).toBe(4);
    expect(rows.every((row) => row.length === rows[0]!.length)).toBe(true);
    expect(verifyLocalComparison(source, criteria, first, result.bytes)).toBe(true);
  });
});

it("独立重读原件及交付 CSV，拒绝调差价、删行、改人数、改总价、旧文件、旧要求及同名换件", () => {
  const before = compareLocalQuotes(files, criteria, first);
  const result = compareLocalQuotes(updated, criteria, next, before.snapshot);
  const verify = (bytes: Buffer) => verifyLocalComparison(updated, criteria, next, bytes, before.snapshot);
  expect(verify(result.bytes)).toBe(true);
  const text = result.bytes.toString();
  for (const tamper of [
    text.replace("150.00", "300.00"),
    text.split("\r\n").slice(0, -1).join("\r\n"),
    text.replace(/,20,/, ",18,"),
    text.replace("4650.00", "4599.00"),
  ]) {
    expect(tamper).not.toBe(text);
    expect(verify(Buffer.from(tamper))).toBe(false);
  }
  expect(verify(before.bytes)).toBe(false);
  expect(verifyLocalComparison(updated, { ...criteria, budget: 4700 }, next, result.bytes, before.snapshot)).toBe(
    false,
  );
  const swapped = [...files, json({ ...revised, taxIncluded: null }, "补价.json")];
  expect(verifyLocalComparison(swapped, criteria, next, result.bytes, before.snapshot)).toBe(false);
});

describe("OPT-05 报价有效期与提前预警 (4A)", () => {
  const at1400 = "2026-12-09T14:00:00+08:00";
  const delivery1600 = "2026-12-09T16:00:00+08:00";

  it("4A: 14:00 发现便宜 150 元的报价 14:30 失效 -> 针对 16:00 交付触发提前提醒；到 16:00 排除已过期报价", () => {
    const expiringQuote = { ...quote, vendor: "乙", price: 4650, validUntil: "2026-12-09T14:30:00+08:00" };
    const source = [json([quote, expiringQuote])];

    const atCheck = compareLocalQuotes(source, criteria, at1400);
    expect(atCheck.facts.recommended).toEqual([2]);
    expect(atCheck.facts.savingCents).toBe(15000);
    expect(atCheck.facts.rows[1]?.eligible).toBe(true);
    expect(verifyLocalComparison(source, criteria, at1400, atCheck.bytes)).toBe(true);

    const alert = detectExpiringWinningOffer(atCheck, delivery1600, at1400);
    expect(alert.shouldWarnEarly).toBe(true);
    expect(alert.expiringWinnerIds).toEqual([2]);
    expect(alert.expiringVendors).toEqual(["乙"]);
    expect(alert.savingCents).toBe(15000);
    expect(alert.earliestValidUntil).toBe("2026-12-09T06:30:00.000Z");

    // At 16:00 scheduled delivery, the 14:30 offer is expired and excluded from recommendations
    const atDelivery = compareLocalQuotes(source, criteria, delivery1600, atCheck.snapshot);
    expect(atDelivery.facts.recommended).toEqual([1]);
    expect(atDelivery.facts.rows[1]?.eligible).toBe(false);
    expect(atDelivery.facts.rows[1]?.issues).toContain("expired");
    expect(atDelivery.bytes.toString()).toContain("报价已过有效期");
    expect(verifyLocalComparison(source, criteria, delivery1600, atDelivery.bytes, atCheck.snapshot)).toBe(true);
  });

  it("4A 对照: 14:00 发现便宜 150 元的报价有效期到 18:00 -> 16:00 交付前保持安静不提前打扰", () => {
    const validLaterQuote = { ...quote, vendor: "乙", price: 4650, quoteValidUntil: "2026-12-09T18:00:00+08:00" };
    const source = [json([quote, validLaterQuote])];

    const atCheck = compareLocalQuotes(source, criteria, at1400);
    expect(atCheck.facts.recommended).toEqual([2]);
    expect(atCheck.facts.savingCents).toBe(15000);

    const alert = detectExpiringWinningOffer(atCheck, delivery1600, at1400);
    expect(alert.shouldWarnEarly).toBe(false);
    expect(alert.expiringWinnerIds).toEqual([]);
    expect(alert.expiringVendors).toEqual([]);
    expect(alert.earliestValidUntil).toBeNull();
  });

  it("支持中文列名「报价有效期」并拒绝缺少时区的报价有效期", () => {
    const csvWithValidity = {
      name: "乙.csv",
      bytes: Buffer.from(
        "\ufeff商家,服务范围,活动日期,人数,币种,报价,含税,其他必付费用,免费取消截止,报价有效期,版本\r\n" +
          '乙,场地、茶歇,2026-12-11,20,人民币,"4,650.00",是,0,2026-12-10T18:00:00+08:00,2026-12-09T14:30:00+08:00,1\r\n',
      ),
    };
    const result = compareLocalQuotes([csv, csvWithValidity], criteria, at1400);
    expect(detectExpiringWinningOffer(result, delivery1600, at1400).shouldWarnEarly).toBe(true);

    const badValidity = { ...quote, vendor: "丙", validUntil: "2026-12-09 14:30:00" };
    expect(() => compareLocalQuotes([json([quote, badValidity])], criteria, at1400)).toThrow();
  });
});
