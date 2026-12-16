export const RULE_EVALUATOR_LIMITS = {
  checks: 100,
  predicates: 100,
  pathLength: 200,
  pathSegments: 32,
} as const;

export type RuleOutcome = "PASS" | "RISK" | "UNKNOWN";
export type RuleOperator = "exists" | "equals" | "not_equals" | "contains"
  | "greater_than" | "greater_or_equal" | "less_than" | "less_or_equal";
export type RuleCheckOutcome = RuleOutcome | "NO_MATCH";

export interface RulePredicate {
  field: string;
  operator: RuleOperator;
  value?: unknown;
}

export type RuleCheck = (RulePredicate & {
  id: string;
  outcome: RuleOutcome;
  reason?: string;
}) | {
  id: string;
  allOf: RulePredicate[];
  outcome: RuleOutcome;
  reason: string;
};

export interface RuleDefinition {
  checks: RuleCheck[];
  defaultOutcome?: RuleOutcome;
}

export type UsedEvidenceField =
  | { missing: true }
  | { missing: true; ambiguous: true }
  | { missing: false; value: unknown };

export interface RuleCheckResult {
  id: string;
  outcome: RuleCheckOutcome;
  reason: string;
}

export interface RuleEvaluationResult {
  outcome: RuleOutcome;
  reason: string;
  fields: Record<string, UsedEvidenceField>;
  checks: RuleCheckResult[];
}

export class RuleEvaluationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuleEvaluationError";
  }
}

const forbiddenPathParts = new Set(["__proto__", "prototype", "constructor"]);
const checkKeys = new Set(["id", "field", "operator", "value", "allOf", "outcome", "reason"]);
const predicateKeys = new Set(["field", "operator", "value"]);
const outcomeValues = new Set<unknown>(["PASS", "RISK", "UNKNOWN"]);
const operators = new Set<unknown>([
  "exists", "equals", "not_equals", "contains",
  "greater_than", "greater_or_equal", "less_than", "less_or_equal",
]);
const defaultReason = "没有检查项匹配，采用规则默认结果。";

type PathRead =
  | { kind: "missing" }
  | { kind: "ambiguous" }
  | { kind: "value"; value: unknown };

type PredicateResult = true | false | "UNKNOWN";

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isUnknownMarker(value: unknown, key: "missing" | "ambiguous"): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === key && value[key] === true;
}

function validateOutcome(value: unknown, label: string): asserts value is RuleOutcome {
  if (!outcomeValues.has(value)) throw new RuleEvaluationError(`${label} must be PASS, RISK, or UNKNOWN.`);
}

function validateId(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,100}$/.test(value)) {
    throw new RuleEvaluationError(`${label} must be a 1–100 character identifier.`);
  }
}

function validateReason(value: unknown, label: string, required: boolean): void {
  if (value === undefined && !required) return;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 500) {
    throw new RuleEvaluationError(`${label} must be a non-empty string of at most 500 characters.`);
  }
}

function validatePath(path: unknown): asserts path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > RULE_EVALUATOR_LIMITS.pathLength) {
    throw new RuleEvaluationError("Rule field must be a non-empty dot path within the configured length limit.");
  }
  const parts = path.split(".");
  if (parts.length > RULE_EVALUATOR_LIMITS.pathSegments
    || parts.some((part) => part.length === 0 || forbiddenPathParts.has(part))) {
    throw new RuleEvaluationError("Rule field contains an invalid or unsafe path segment.");
  }
}

function validatePredicate(value: unknown, label: string, allowedKeys: Set<string>): asserts value is RulePredicate {
  if (!isRecord(value) || Object.keys(value).some((key) => !allowedKeys.has(key))) {
    throw new RuleEvaluationError(`${label} must be a plain predicate object with supported fields only.`);
  }
  validatePath(value.field);
  if (!operators.has(value.operator)) throw new RuleEvaluationError(`${label} uses an unsupported operator.`);
  if (value.operator === "exists") {
    if (Object.hasOwn(value, "value")) throw new RuleEvaluationError(`${label} with exists must not include value.`);
  } else if (!Object.hasOwn(value, "value") || value.value === undefined) {
    throw new RuleEvaluationError(`${label} requires a value for ${String(value.operator)}.`);
  }
}

function ownDataProperty(value: object, key: string): PathRead {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !Object.hasOwn(descriptor, "value")) return { kind: "missing" };
  const item: unknown = descriptor.value;
  if (item === undefined || isUnknownMarker(item, "missing")) return { kind: "missing" };
  if (isUnknownMarker(item, "ambiguous")) return { kind: "ambiguous" };
  return { kind: "value", value: item };
}

function readPath(root: Record<string, unknown>, path: string): PathRead {
  let current: unknown = root;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return { kind: "missing" };
    const next = ownDataProperty(current, part);
    if (next.kind !== "value") return next;
    current = next.value;
  }
  return { kind: "value", value: current };
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => jsonEqual(item, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index] && jsonEqual(left[key], right[key]));
}

function evaluatePredicate(predicate: RulePredicate, evidence: Record<string, unknown>, fields: Record<string, UsedEvidenceField>): PredicateResult {
  const field = predicate.field;
  let read = readPath(evidence, field);
  fields[field] = read.kind === "value"
    ? { missing: false, value: read.value }
    : read.kind === "ambiguous"
      ? { missing: true, ambiguous: true }
      : { missing: true };

  if (predicate.operator === "exists") {
    if (read.kind !== "value") return "UNKNOWN";
    return read.value !== null;
  }
  if (read.kind !== "value" || read.value === null) return "UNKNOWN";

  switch (predicate.operator) {
    case "equals": return jsonEqual(read.value, predicate.value);
    case "not_equals": return !jsonEqual(read.value, predicate.value);
    case "contains":
      if (typeof read.value === "string" && typeof predicate.value === "string") return read.value.includes(predicate.value);
      if (Array.isArray(read.value)) return read.value.some((item) => jsonEqual(item, predicate.value));
      return "UNKNOWN";
    case "greater_than":
    case "greater_or_equal":
    case "less_than":
    case "less_or_equal":
      if (typeof read.value !== "number" || !Number.isFinite(read.value)
        || typeof predicate.value !== "number" || !Number.isFinite(predicate.value)) return "UNKNOWN";
      switch (predicate.operator) {
        case "greater_than": return read.value > predicate.value;
        case "greater_or_equal": return read.value >= predicate.value;
        case "less_than": return read.value < predicate.value;
        case "less_or_equal": return read.value <= predicate.value;
      }
  }
}

function validateDefinition(definition: unknown): asserts definition is RuleDefinition {
  if (!isRecord(definition)) throw new RuleEvaluationError("Rule definition must be a plain object.");
  if (!Array.isArray(definition.checks) || definition.checks.length === 0 || definition.checks.length > RULE_EVALUATOR_LIMITS.checks) {
    throw new RuleEvaluationError(`Rule checks must contain between 1 and ${RULE_EVALUATOR_LIMITS.checks} items.`);
  }
  if (definition.defaultOutcome !== undefined) validateOutcome(definition.defaultOutcome, "defaultOutcome");
  let predicateCount = 0;
  const ids = new Set<string>();
  for (const [index, raw] of definition.checks.entries()) {
    const label = `checks[${index}]`;
    if (!isRecord(raw) || Object.keys(raw).some((key) => !checkKeys.has(key))) {
      throw new RuleEvaluationError(`${label} must be a plain check object with supported fields only.`);
    }
    validateId(raw.id, `${label}.id`);
    if (ids.has(raw.id)) throw new RuleEvaluationError(`${label}.id must be unique.`);
    ids.add(raw.id);
    validateOutcome(raw.outcome, `${label}.outcome`);

    const compound = Object.hasOwn(raw, "allOf");
    if (compound) {
      if (Object.hasOwn(raw, "field") || Object.hasOwn(raw, "operator") || Object.hasOwn(raw, "value")) {
        throw new RuleEvaluationError(`${label} cannot combine allOf with a single predicate.`);
      }
      if (!Array.isArray(raw.allOf) || raw.allOf.length === 0) {
        throw new RuleEvaluationError(`${label}.allOf must contain at least one predicate.`);
      }
      validateReason(raw.reason, `${label}.reason`, true);
      for (const [predicateIndex, predicate] of raw.allOf.entries()) {
        validatePredicate(predicate, `${label}.allOf[${predicateIndex}]`, predicateKeys);
        predicateCount += 1;
      }
    } else {
      if (Object.hasOwn(raw, "allOf")) throw new RuleEvaluationError(`${label}.allOf must be an array.`);
      validatePredicate(raw, label, checkKeys);
      validateReason(raw.reason, `${label}.reason`, false);
      predicateCount += 1;
    }
    if (predicateCount > RULE_EVALUATOR_LIMITS.predicates) {
      throw new RuleEvaluationError(`Rule definitions may contain at most ${RULE_EVALUATOR_LIMITS.predicates} predicates.`);
    }
  }
}

/**
 * Retest P2-V1: a definition written in the checks[] format must pass validation before it is stored. An
 * unsupported operator (e.g. "gte") or a malformed check otherwise registers, reviews and activates, then judges
 * every event UNKNOWN and opens a run-away of model/investigation tasks. Returns the error message, or undefined
 * when the definition is acceptable to store. Shapes without a checks[] array (higher-level drafts) are left alone.
 */
export function ruleDefinitionError(definition: unknown): string | undefined {
  if (!isRecord(definition) || !Array.isArray(definition.checks)) return undefined;
  try { validateDefinition(definition); return undefined; }
  catch (e) { return e instanceof RuleEvaluationError ? e.message : "规则定义无效"; }
}

/** Evaluate a bounded, data-only rule definition against source evidence. */
export function evaluateRuleDefinition(definition: unknown, evidence: Record<string, unknown>): RuleEvaluationResult {
  validateDefinition(definition);
  if (!isRecord(evidence)) throw new RuleEvaluationError("Rule evidence must be a plain object.");

  const fields: Record<string, UsedEvidenceField> = {};
  const checks: RuleCheckResult[] = [];
  for (const check of definition.checks) {
    const reason = check.reason?.trim() || "命中规则检查项。";
    const predicates = "allOf" in check ? check.allOf : [check];
    let unknown = false;
    let noMatch = false;
    for (const predicate of predicates) {
      const result = evaluatePredicate(predicate, evidence, fields);
      if (result === false) {
        noMatch = true;
        break;
      }
      if (result === "UNKNOWN") unknown = true;
    }
    checks.push(noMatch
      ? { id: check.id, outcome: "NO_MATCH", reason: "至少一个必需条件明确不成立。" }
      : unknown
        ? { id: check.id, outcome: "UNKNOWN", reason: "所需证据缺失或存在歧义。" }
        : { id: check.id, outcome: check.outcome, reason });
  }

  const selected = checks.find((check) => check.outcome === "RISK")
    ?? checks.find((check) => check.outcome === "UNKNOWN")
    ?? checks.find((check) => check.outcome === "PASS");
  if (selected) return { outcome: selected.outcome as RuleOutcome, reason: selected.reason, fields, checks };

  const outcome = definition.defaultOutcome ?? "UNKNOWN";
  const defaultResult = checks.find((check) => check.outcome === outcome);
  return { outcome, reason: defaultResult?.reason ?? defaultReason, fields, checks };
}
