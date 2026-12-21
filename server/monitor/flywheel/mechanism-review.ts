import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AppConfig } from "../../config.ts";
import { growthDirectory } from "../growth.ts";
import { verifiedBlockerSql } from "../ledger/report.ts";
import { localScope } from "../personal.ts";
import type { MonitorDatabase } from "../store/database.ts";
import type { StoreScope, StoreTransaction } from "../store/types.ts";
import { recordRepeatedOmission } from "../improvement-loop.ts";

// A developer-facing projection, never an instruction for an executor. Only
// allow-listed labels, counts and dates cross the filesystem boundary.
const topics = {
  query: [
    "记录查询被拒绝",
    "核对工具确认与数据源授权，在授权缺失时验证不会重复出卡或转去验收脚本。",
    "authorization.ts · tools/final-fixes.test.ts",
  ],
  budget: [
    "用量上限阻止执行",
    "检查续跑是否带着已耗尽的预算再次派发。验证受阻时保留进度并停止自动返工。",
    "tools/gateway.ts · tools/final-fixes.test.ts",
  ],
  command: [
    "检查命令未通过",
    "核对交办与检查所需的入口、依赖和运行条件。缺少前置条件时应保留真实原因。",
    "managed-bots/acceptance.ts · managed-bots/acceptance.test.ts",
  ],
  json: [
    "JSON 字段未通过",
    "核对实际文件、字段路径和类型。涉及修改外部状态时还要验证真实回执。",
    "managed-bots/spec.ts · managed-bots/managed.test.ts",
  ],
  selection: [
    "表格选行未通过",
    "用比较列顺序相反、并列和缺失值的样例复验选行规则与交付结果。",
    "managed-bots/selection.ts · managed-bots/selection.test.ts",
  ],
  header: [
    "CSV 表头未通过",
    "核对列名和验收要求的来源，复测同类任务能否带上表头检查。",
    "managed-bots/lessons.ts · managed-bots/managed.test.ts",
  ],
  file: [
    "交付文件未通过",
    "核对产物路径、格式、实际内容及交付前后的一致性。",
    "managed-bots/acceptance.ts · managed-bots/acceptance.test.ts",
  ],
  integrity: [
    "验收输入发生变化",
    "检查冻结输入、验收脚本和复用文件的边界，验证篡改不会通过。",
    "managed-bots/acceptance.ts · managed-bots/activation.test.ts",
  ],
  reply: [
    "回复内容未通过",
    "核对验收要求是否来自本次明确的交付约定，避免把自由表述误判为漏项。",
    "managed-bots/spec.ts · managed-bots/managed.test.ts",
  ],
  other: [
    "其他验收问题",
    "检查验收结果和检查项能否一一对应，补充可重复验证的分类。",
    "managed-bots/lessons.ts · managed-bots/lessons.test.ts",
  ],
} as const;
type Topic = keyof typeof topics;
const keys = new Map<string, Topic>([
  ["query", "query"],
  ["budget", "budget"],
  ["v1:limit.tokens", "budget"],
  ["v1:integrity.inputs_changed", "integrity"],
  ["v1:exit_code", "command"],
  ["v1:test_report", "command"],
  ["v1:json_field", "json"],
  ["v1:csv_header", "header"],
  ["v1:row_selection.keep", "selection"],
  ["v1:row_selection.ignore", "selection"],
  ["v1:row_selection.review", "selection"],
  ["v1:row_selection.output", "selection"],
  ["v1:file_exists", "file"],
  ["v1:file_contains", "file"],
  ["v1:reply_contains", "reply"],
  ["v1:html_element", "file"],
  ["v1:svg_image", "file"],
]);

type Observation = {
  task: string;
  revision: number;
  attempt: number;
  items: string[];
  day: string;
  passed: boolean;
  retried: boolean;
};

// New checks record their categories in the same commit as the verdict, even
// if the Bot lesson savepoint failed. For older versions reconstruct only
// learning-enabled attempts with an actual lesson hit. Never read old prompts,
// filenames, command output or the free-text contents of an improvement.
export async function observations(tx: StoreTransaction) {
  const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
  return (
    await tx.query<Observation>(
      `WITH recorded AS (
    SELECT object_id AS task, (details->>'revision')::int AS revision, (details->>'attempt')::int AS attempt,
      ARRAY(SELECT jsonb_array_elements_text(details->'reviewItems')) AS items, occurred_at AS at
    FROM audit_log WHERE ${scoped} AND object_type='task' AND outcome='FAILED'
      AND action IN ('task.acceptance.failed','task.managed.failed') AND jsonb_typeof(details->'reviewItems')='array'
    ), legacy AS (
      SELECT task_id,task_revision,attempt,array_agg(DISTINCT check_key) AS items,min(created_at) AS at
      FROM monitor_lesson_hits WHERE ${scoped} AND source_kind='acceptance'
      GROUP BY task_id,task_revision,attempt
    ), evidence AS (
      SELECT * FROM recorded
      UNION ALL
      SELECT subject.task_id::text, subject.task_revision, subject.attempt,
        CASE WHEN blocker.reason IS NULL THEN subject.items ELSE ARRAY[blocker.reason] END, subject.at
      FROM legacy subject
      LEFT JOIN LATERAL (${verifiedBlockerSql}) blocker ON true
      WHERE NOT EXISTS (SELECT 1 FROM recorded n WHERE n.task=subject.task_id::text
        AND n.revision=subject.task_revision AND n.attempt=subject.attempt)
    )
    SELECT e.task,e.revision,e.attempt,e.items,to_char(e.at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS day,
      EXISTS (SELECT 1 FROM monitor_task_acceptance_results WHERE ${scoped} AND task_id=t.id
        AND task_revision=e.revision AND attempt>e.attempt AND verdict='PASSED') AS passed,
      EXISTS (SELECT 1 FROM monitor_context_deliveries WHERE ${scoped} AND task_id=t.id AND revision=e.revision
        AND attempt=e.attempt+1 AND reason='rework' AND receipt_state IN ('accepted','queued')) AS retried
    FROM evidence e JOIN (SELECT id FROM monitor_tasks WHERE ${scoped}) t ON t.id::text=e.task`,
      [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId],
    )
  ).rows;
}

const signature = "# MonitorBot 机制复盘\n<!-- generated:monitorbot-mechanism-review -->\n";
export function renderReview(rows: Observation[]) {
  const groups = new Map<
    Topic,
    { tasks: Set<string>; versions: Set<string>; tries: Set<string>; retried: number; passed: number; last: string }
  >();
  const attempts = new Set<string>();
  for (const row of rows) {
    const version = row.task + "/" + row.revision,
      attempt = version + "/" + row.attempt;
    attempts.add(attempt);
    for (const item of row.items) {
      const topic = keys.get(item) ?? "other";
      const g = groups.get(topic) ?? {
        tasks: new Set<string>(),
        versions: new Set<string>(),
        tries: new Set<string>(),
        retried: 0,
        passed: 0,
        last: "",
      };
      if (g.tries.has(attempt)) continue;
      g.tries.add(attempt);
      g.versions.add(version);
      g.tasks.add(row.task);
      if (row.retried) g.retried++;
      if (row.passed) g.passed++;
      if (/^\d{4}-\d{2}-\d{2}$/.test(row.day) && row.day > g.last) g.last = row.day;
      groups.set(topic, g);
    }
  }
  const repeat = (g: { tries: Set<string>; versions: Set<string> }) => g.tries.size - g.versions.size;
  const sorted = [...groups].sort(([a, x], [b, y]) => repeat(y) - repeat(x) || y.tasks.size - x.tasks.size || a.localeCompare(b));
  const lines = [
    signature,
    "仅供本机开发排查。以下是有凭证的现象和建议验证的方向。返工成功不能证明根因已消除。",
    "",
    "共 " + attempts.size + " 次受阻或未通过的尝试，按同一版需求重复出现的次数排序。一次尝试可以涉及多个问题。",
    "",
  ];
  if (sorted.length)
    lines.push(
      "| 现象 | 任务数 | 尝试数 | 同版再现 | 已发起返工 | 同版后来通过 | 最近出现 |",
      "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
    );
  for (const [key, g] of sorted)
    lines.push(
      "| " + [topics[key][0], g.tasks.size, g.tries.size, repeat(g), g.retried, g.passed, g.last || "未知"].join(" | ") + " |",
    );
  if (sorted.length)
    lines.push(
      "",
      "已发起返工按紧接着一次执行的接收回执统计。同版后来通过按有后续成功验收的失败尝试统计。日期采用北京时间。",
      "",
      "## 建议验证",
      "",
    );
  for (const [key] of sorted) {
    const [title, action, location] = topics[key];
    lines.push("- **" + title + "**　" + action + "（server/monitor 下的 " + location + "）");
  }
  return lines.join("\n") + "\n\n本文件由本机记录自动重建。开发结论请写入项目中的 docs/个人助理/MonitorBot机制复盘.md。\n";
}

export const reviewFile = "机制复盘.md";

// Atomic replacement makes retries, restarts and interrupted writes harmless.
// The profile is a private directory, outside the repository and task workspaces.
export async function publishReview(root: string, body: string) {
  // Do not follow a link in either generated directory, even on first use.
  const growth = dirname(root);
  await mkdir(dirname(growth), { recursive: true, mode: 0o700 });
  for (const dir of [growth, root]) {
    await mkdir(dir, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e;
    });
    if (!(await lstat(dir)).isDirectory()) throw new Error("Unexpected review directory");
  }
  const target = join(root, reviewFile);
  const stat = await lstat(target).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (stat) {
    if (!stat.isFile()) throw new Error("Invalid review file");
    const old = await readFile(target, "utf8");
    if (!old.startsWith(signature)) throw new Error("Unknown review file");
    if (old === body && (stat.mode & 0o777) === 0o600) return;
  }
  const tmp = target + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, body, { flag: "wx", mode: 0o600 });
    await rename(tmp, target);
  } finally {
    await rm(tmp, { force: true });
  }
}

async function recordObservedOmissions(
  tx: StoreTransaction,
  scope: StoreScope,
  rows: readonly Observation[],
): Promise<void> {
  const grouped = new Map<string, { topic: Topic; attempts: Set<string>; tasks: Set<string>; lastDay: string }>();
  for (const row of rows) {
    const attempt = `${row.task}/${row.revision}/${row.attempt}`;
    for (const item of row.items) {
      const topic = keys.get(item) ?? "other";
      const defectKey = keys.has(item) ? `check_omission:${item}` : "check_omission:other";
      const entry = grouped.get(defectKey) ?? {
        topic,
        attempts: new Set<string>(),
        tasks: new Set<string>(),
        lastDay: "",
      };
      entry.attempts.add(attempt);
      entry.tasks.add(row.task);
      if (/^\d{4}-\d{2}-\d{2}$/.test(row.day) && row.day > entry.lastDay) entry.lastDay = row.day;
      grouped.set(defectKey, entry);
    }
  }
  for (const [defectKey, entry] of grouped) {
    if (entry.attempts.size < 2) continue;
    try {
      await tx.query("SAVEPOINT mechanism_review_omission");
      await recordRepeatedOmission(tx, scope, {
        defectKey,
        scopeRef: "mechanism_review",
        reproSample: {
          topic: entry.topic,
          label: topics[entry.topic][0],
          attempts: entry.attempts.size,
          tasks: entry.tasks.size,
          lastDay: entry.lastDay || null,
        },
      });
      await tx.query("RELEASE SAVEPOINT mechanism_review_omission");
    } catch {
      await tx.query("ROLLBACK TO SAVEPOINT mechanism_review_omission").catch(() => undefined);
    }
  }
}

export async function refreshReview(database: MonitorDatabase, config: Pick<AppConfig, "personal" | "learning">) {
  if (!config.personal || config.learning === false) return;
  const root = growthDirectory(config.personal);
  const scope = localScope(config.personal);
  await database.transaction(scope, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["review:" + config.personal]);
    const rows = await observations(tx);
    await recordObservedOmissions(tx, scope, rows);
    await publishReview(root, renderReview(rows));
  });
}
