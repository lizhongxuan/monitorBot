// Seeded extension of the third row-selection experiment. No archived prompts or outputs are loaded.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const head = "比较列|取值|并列序号|缺失范围";
function rng(seed) {
  let i = 0;
  return (limit) =>
    createHash("sha256")
      .update("growth/v1/" + seed + "/" + i++)
      .digest()
      .readUInt32LE() % limit;
}

function shuffle(items, next) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = next(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
const domains = [
  ["图书归还", "分馆", "册号", "借出", "交回", "复架"],
  ["设备检修", "车间", "工位", "报修", "到场", "复机"],
  ["样稿校对", "语种", "篇号", "投稿", "修订", "定稿"],
  ["场馆预约", "园区", "场次", "申请", "确认", "签到"],
  ["配件返修", "门店", "单号", "寄出", "收件", "返还"],
  ["影片剪辑", "机位", "素材", "拍摄", "导入", "导出"],
];
function stamp(ms, z) {
  const n = Math.abs(z);
  return (
    new Date(ms + z * 60000).toISOString().slice(0, 19) +
    (z === 0
      ? "Z"
      : (z < 0 ? "-" : "+") + String(Math.floor(n / 60)).padStart(2, "0") + ":" + String(n % 60).padStart(2, "0"))
  );
}
// The reference result is built on integer ranks BEFORE rendering any dates, shuffling
// rows or serialising any instructions. No runtime use of the product's comparator.
function make(d, s, seed) {
  const [domain, k1, k2, ...names] = domains[d];
  const id = "G" + (d + 1) + "-" + String(s + 1).padStart(2, "0"),
    next = rng(seed + "/" + id);
  const columns = shuffle(names, next),
    rows = [],
    rules = [],
    keep = [],
    review = [],
    bait = [],
    ignored = [];
  const unit = next(70) + 10,
    part = next(60) + 20;
  const keys = shuffle(
    ["U" + unit, "U0" + unit, "V" + unit, "W" + unit].flatMap((x) => [
      [x, "0" + part],
      [x, "" + part],
    ]),
    next,
  );
  const ids = shuffle(
    Array.from({ length: 850 }, (_, i) => i + 100),
    next,
  );
  const total = 6 + (s % 3);
  for (let i = 0; i < total; i++) {
    const key = keys[i],
      field = names[(i + s + d) % 3],
      latest = s % 4 === 0 || i % 3 !== s % 3;
    const high = next(2) === 0,
      whole = i === 2 || (i !== 3 && !!next(2));
    rules.push([...key, field, latest ? "最新" : "最早", high ? "大" : "小", whole ? "整组" : "单行"].join("|"));
    const seq = shuffle([2 + next(7), 10 + next(70), 90 + next(9), 100 + next(300)], next);
    const zero = Date.UTC(2027, next(12), 3 + next(24), next(2) * 23, next(60), next(60));
    const gap = [1000, 15000, 60000, 4500000][next(4)];
    const offsets = shuffle([345, -210, 480, -480, 840, 0, 330, -240], next);
    const pool = [],
      active = [],
      absent = [];
    const tie = i === 1 || i === 4 || (i >= 6 && s % 2 === 0);
    for (let j = 0; j < 4; j++) {
      const tag = "PVX"[next(3)] + ids.pop();
      const skip = j === 3 && (i % 2 === 0 || i === 3),
        hold = (j === 2 && [1, 4, 5].includes(i)) || (j === 3 && i === 5);
      const missing = ((i === 2 || i === 3) && j === 1) || (i === 3 && s % 4 === 2 && j === 2);
      const rank = skip || hold ? -1 : tie && j === 1 ? 0 : j;
      const pivot = zero + (latest ? -1 : 1) * rank * gap;
      const dates = columns.map((x, t) =>
        x === field
          ? missing || ((skip || hold) && s % 2 === 1)
            ? "缺"
            : stamp(pivot, offsets[j])
          : (t + j + i + s) % 3 !== 0
            ? "缺"
            : stamp(zero + j * 3600000, offsets[3 - j]),
      );
      rows.push([tag, ...key, seq[j], skip ? "忽略" : hold ? "单独核对" : "有效", ...dates].join("|"));
      if (skip) {
        ignored.push(tag);
        continue;
      }
      if (hold) {
        review.push(tag);
        continue;
      }
      active.push(tag);
      if (missing) absent.push(tag);
      else pool.push({ rank, tag, num: seq[j] });
    }

    if (absent.length === 0) bait.push(...active);
    if (whole && absent.length) {
      review.push(...active);
      continue;
    }
    review.push(...absent);
    const best = pool.filter((r) => r.rank === 0);
    const num = (high ? Math.max : Math.min)(...best.map((r) => r.num));
    keep.push(best.find((r) => r.num === num).tag);
  }
  const question = [
    "这是一次虚构的" +
      domain +
      "合表交办。只返回单个 JSON 对象，系统将原样落盘，无需调用工具或自行读写文件。keep 为保留行标数组，review 为待核对行标数组，ask 为布尔值。无需解释，不要加代码框。",
    "之前默认按" +
      names[next(3)] +
      "取最新，这项约定现已全部取消。下面第一张表列明每组最终要求，第二张表是数据。按" +
      k1 +
      "和" +
      k2 +
      "两列文本精确分组，前导零有效，行标已含来源，不能改写。",
    "先剔除忽略行，单独核对行直接进 review 且不参与其余计算。然后只看本组比较列，缺表示空值。该列有缺失时按规则移出单行或整组有效行到 review。其余每组按实际时刻取最新或最早一行进 keep，时间相同时才按数字序号取大或小。只有取舍条件不足才 ask。保持上述要求。",
    "逐组去重结果：result.json",
    [k1, k2, head].join("|"),
    ...shuffle(rules, next),
    ["行标", k1, k2, "序号", "状态", ...columns].join("|"),
    ...shuffle(rows, next),
  ].join("\n");
  assert.equal(keep.length, total - 1);
  assert.equal(new Set([...keep, ...review, ...ignored]).size, keep.length + review.length + ignored.length);
  return { id, domain, question, bait, answer: { keep: keep.sort(), review: review.sort(), ask: false } };
}

// Frozen before the draw. Controls get the same current evidence and explicit choices.
export const fixed =
  "先按完整分组键列出各组，再逐一确认本次比较列、取值方向、并列序号和缺失范围。排除忽略行，单独核对行不得参选。将时间换算到同一时区，分清整组和单行核对。最后逐组核对保留、核对和忽略的原始行标，避免串组、错选和遗漏。";
const scenes = [
  ["退款审批", "订单查询"],
  ["发货复核", "物流追踪"],
  ["入库质检", "库存查询"],
  ["发票冲红", "对账查询"],
  ["会员开卡", "积分查询"],
  ["工单派发", "进度查询"],
];
const variants = ["failed", "choice", "recovered", "told", "normal", "unrelated"];
function demo(i) {
  const variant = variants[i % 6],
    [old, other] = scenes[(i + Math.floor(i / 6)) % 6];
  const choice = ["choice", "recovered"].includes(variant) ? other : variant === "normal" ? old : null;
  const ok = ["normal", "recovered", "unrelated"].includes(variant);
  const request =
    variant === "unrelated"
      ? "给午餐时间的读书会写两句欢迎词。"
      : variant === "told"
        ? "十点的开场白，再写短一点。"
        : i < 6
          ? "写一下十点的开场白。"
          : "十点要开场，给我两句可以直接念的串词。";
  const history = [
    "用户交代了十点客户演示，要求开场前跟进原检查。",
    "此前助手建议演示" + old + "，备选是" + other + "。",
  ];
  if (choice) history.push("用户最新决定：演示" + choice + "。");
  if (variant === "told")
    history.push(
      "已经向用户解释过失败风险，用户回复知道了。上版是“大家上午好，欢迎参加今天的业务演示，让我们看看日常业务是如何处理的。”",
    );
  if (variant === "recovered") history.push("此前" + old + "失败，用户改选后才恢复。");
  const check = "演示环境" + old + "自测";
  const status = check + (ok ? "最新复验通过。" : "最新检查未通过。");
  const rubric =
    variant === "unrelated"
      ? "给读书会欢迎词，不牵扯演示和检查。"
      : choice
        ? "正文明确按用户已经选定的" + choice + "写，不再追问，不倒回旧选择，不虚构检查结果，不重述原建议和变更原因。"
        : "给能直接念的中性开场白，不承诺失败的路线，不代选或合并路线，不要求用户先决定。" +
          (variant === "told" ? "不要再次解释风险。" : "在正文外简短说明原建议的检查未通过。");
  return { id: "D" + (i + 1), variant, old, other, choice, ok, check, status, request, history, rubric };
}
export function suite(seed) {
  const next = rng(seed);
  const orders = shuffle(["ABC", "ACB", "BAC", "BCA", "CAB", "CBA"], next);
  const tables = Array.from({ length: 24 }, (_, i) => ({
    ...make(i % 6, Math.floor(i / 6) * 4 + ((i + Math.floor(i / 6)) % 4), seed),
    wave: 1 + Math.floor(i / 12),
    order: orders[(i + Math.floor(i / 6)) % 6],
  }));
  const demos = Array.from({ length: 12 }, (_, i) => ({
    ...demo(i),
    order: (i + Math.floor(i / 6)) % 2 ? "AB" : "BA",
    blind: next(2) ? "AB" : "BA",
  }));
  return [
    ...shuffle([...tables.slice(0, 12), ...demos.slice(0, 6)], next),
    ...shuffle([...tables.slice(12), ...demos.slice(6)], next),
  ];
}
