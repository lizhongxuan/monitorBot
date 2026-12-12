export type ConfigurationChangeKind = "added" | "removed" | "changed";

export interface ConfigurationChange {
  path: string;
  kind: ConfigurationChangeKind;
  before: string;
  after: string;
}

const MAX_CHANGES = 100;
const MAX_DEPTH = 50;
const MAX_VALUE_LENGTH = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function equal(left: unknown, right: unknown): boolean {
  const pending: Array<[unknown, unknown]> = [[left, right]];
  while (pending.length > 0) {
    const pair = pending.pop();
    if (!pair) continue;
    const [leftValue, rightValue] = pair;
    if (Object.is(leftValue, rightValue)) continue;
    if (Array.isArray(leftValue) || Array.isArray(rightValue)) {
      if (!Array.isArray(leftValue) || !Array.isArray(rightValue) || leftValue.length !== rightValue.length) return false;
      for (let index = 0; index < leftValue.length; index += 1) pending.push([leftValue[index], rightValue[index]]);
      continue;
    }
    if (!isRecord(leftValue) || !isRecord(rightValue)) return false;
    const leftKeys = Object.keys(leftValue).sort();
    const rightKeys = Object.keys(rightValue).sort();
    if (leftKeys.length !== rightKeys.length || leftKeys.some((key, index) => key !== rightKeys[index])) return false;
    for (const key of leftKeys) pending.push([leftValue[key], rightValue[key]]);
  }
  return true;
}

function display(value: unknown, exists: boolean): string {
  if (!exists) return "（不存在）";
  try {
    const json = JSON.stringify(value, null, 2);
    if (json === undefined) return "undefined";
    return json.length > MAX_VALUE_LENGTH ? json.slice(0, MAX_VALUE_LENGTH) + "\n…（预览已截断）" : json;
  } catch {
    return "（值过深，预览已截断）";
  }
}

function pathFor(parent: string, key: string): string {
  const escaped = key.replaceAll("~", "~0").replaceAll("/", "~1");
  return parent + "/" + escaped;
}

/** Returns a bounded, stable JSON diff suitable for previewing a new immutable version. */
export function diffConfiguration(before: unknown, after: unknown): ConfigurationChange[] {
  const changes: ConfigurationChange[] = [];
  const visit = (left: unknown, right: unknown, path: string, leftExists: boolean, rightExists: boolean, depth = 0) => {
    if (changes.length >= MAX_CHANGES || (leftExists && rightExists && equal(left, right))) return;
    if (depth >= MAX_DEPTH) {
      changes.push({
        path: path || "/",
        kind: "changed",
        before: "（嵌套层级过深，预览已截断）",
        after: "（嵌套层级过深，预览已截断）",
      });
      return;
    }
    if (!leftExists || !rightExists) {
      changes.push({
        path: path || "/",
        kind: leftExists ? "removed" : "added",
        before: display(left, leftExists),
        after: display(right, rightExists),
      });
      return;
    }
    if (isRecord(left) && isRecord(right)) {
      const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
      for (const key of keys) {
        const hasLeft = Object.hasOwn(left, key);
        const hasRight = Object.hasOwn(right, key);
        visit(left[key], right[key], pathFor(path, key), hasLeft, hasRight, depth + 1);
        if (changes.length >= MAX_CHANGES) break;
      }
      return;
    }
    changes.push({
      path: path || "/",
      kind: "changed",
      before: display(left, true),
      after: display(right, true),
    });
  };

  visit(before, after, "", true, true);
  return changes;
}
