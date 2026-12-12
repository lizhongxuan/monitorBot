export const CONNECTOR_PARAMETER_LIMITS = {
  depth: 8,
  properties: 100,
  schemaNodes: 256,
  arrayItems: 100,
  stringLength: 4_096,
  propertyNameLength: 100,
  pathLength: 512,
} as const;

export type ConnectorParameterErrorCode =
  | "INVALID_CONTRACT"
  | "INVALID_PARAMETERS"
  | "REQUIRED"
  | "TYPE_MISMATCH"
  | "UNKNOWN_PROPERTY"
  | "ENUM_MISMATCH"
  | "OUT_OF_RANGE"
  | "LIMIT_EXCEEDED";

export type ValidationResult =
  | { ok: true }
  | { ok: false; path: string; code: ConnectorParameterErrorCode };

type Primitive = string | number | boolean;

interface StringSchema {
  type: "string";
  enum?: Primitive[];
  minLength?: number;
  maxLength?: number;
}

interface NumberSchema {
  type: "number" | "integer";
  enum?: Primitive[];
  minimum?: number;
  maximum?: number;
}

interface BooleanSchema {
  type: "boolean";
  enum?: Primitive[];
}

interface ArraySchema {
  type: "array";
  items: ParsedSchema;
  maxItems?: number;
}

interface ObjectSchema {
  type: "object";
  properties: Map<string, ParsedSchema>;
  required: Set<string>;
}

type ParsedSchema = StringSchema | NumberSchema | BooleanSchema | ArraySchema | ObjectSchema;
type ParseResult = { ok: true; schema: ParsedSchema | null } | { ok: false; path: string };
type OwnEntries = { ok: true; entries: Map<string, unknown> } | { ok: false };

const supportedTypes = new Set(["object", "array", "string", "number", "integer", "boolean"]);
const allowedKeywords = new Set([
  "type", "required", "properties", "items", "enum", "minLength", "maxLength", "minimum", "maximum", "maxItems",
]);
const forbiddenPropertyNames = new Set(["__proto__", "prototype", "constructor"]);
const success: ValidationResult = { ok: true };

function fail(code: ConnectorParameterErrorCode, path = "$" ): ValidationResult {
  return { ok: false, path: path.slice(0, CONNECTOR_PARAMETER_LIMITS.pathLength), code };
}

function schemaFailure(path: string): ParseResult {
  return { ok: false, path };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownEntries(value: unknown, maxProperties: number): OwnEntries {
  if (!isPlainObject(value)) return { ok: false };
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string") || keys.length > maxProperties) return { ok: false };
  const entries = new Map<string, unknown>();
  for (const key of keys as string[]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return { ok: false };
    entries.set(key, descriptor.value);
  }
  return { ok: true, entries };
}

function ownArrayItems(value: unknown, maximum: number): unknown[] | null {
  if (!Array.isArray(value)) return null;
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (!lengthDescriptor || !Object.hasOwn(lengthDescriptor, "value")) return null;
  const length: unknown = lengthDescriptor.value;
  if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > maximum) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string" || (key !== "length" && !/^(0|[1-9][0-9]*)$/.test(key)))) return null;
  const items: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return null;
    items.push(descriptor.value);
  }
  return keys.length === length + 1 ? items : null;
}

function propertyPath(path: string, property: string): string {
  const next = /^[A-Za-z_][A-Za-z0-9_-]*$/.test(property)
    ? `${path}.${property}`
    : `${path}[${JSON.stringify(property)}]`;
  return next.slice(0, CONNECTOR_PARAMETER_LIMITS.pathLength);
}

function isPrimitive(value: unknown): value is Primitive {
  return typeof value === "string" || typeof value === "boolean"
    || (typeof value === "number" && Number.isFinite(value));
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "object": return isPlainObject(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean": return typeof value === "boolean";
    default: return false;
  }
}

function parseSchema(value: unknown, path: string, depth: number, count: { value: number }): ParseResult {
  if (depth > CONNECTOR_PARAMETER_LIMITS.depth) return schemaFailure(path);
  count.value += 1;
  if (count.value > CONNECTOR_PARAMETER_LIMITS.schemaNodes) return schemaFailure(path);
  const source = ownEntries(value, CONNECTOR_PARAMETER_LIMITS.properties + allowedKeywords.size);
  if (!source.ok) return schemaFailure(path);
  if ([...source.entries.keys()].some((key) => !allowedKeywords.has(key))) return schemaFailure(path);

  const type = source.entries.get("type");
  if (typeof type !== "string" || !supportedTypes.has(type)) return schemaFailure(path);

  let enumValues: Primitive[] | undefined;
  if (source.entries.has("enum")) {
    const rawEnum = ownArrayItems(source.entries.get("enum"), CONNECTOR_PARAMETER_LIMITS.arrayItems);
    if (!rawEnum || rawEnum.length === 0 || !["string", "number", "integer", "boolean"].includes(type)) return schemaFailure(`${path}.enum`);
    enumValues = [];
    for (const item of rawEnum) {
      if (!isPrimitive(item) || !matchesType(item, type)) return schemaFailure(`${path}.enum`);
      if (typeof item === "string" && [...item].length > CONNECTOR_PARAMETER_LIMITS.stringLength) return schemaFailure(`${path}.enum`);
      enumValues.push(item);
    }
  }

  if (type === "object") {
    const properties = new Map<string, ParsedSchema>();
    if (source.entries.has("properties")) {
      const rawProperties = ownEntries(source.entries.get("properties"), CONNECTOR_PARAMETER_LIMITS.properties);
      if (!rawProperties.ok) return schemaFailure(`${path}.properties`);
      for (const [key, rawSchema] of rawProperties.entries) {
        if (key.length === 0 || [...key].length > CONNECTOR_PARAMETER_LIMITS.propertyNameLength || forbiddenPropertyNames.has(key)) {
          return schemaFailure(`${path}.properties`);
        }
        const result = parseSchema(rawSchema, propertyPath(`${path}.properties`, key), depth + 1, count);
        if (!result.ok || !result.schema) return schemaFailure(result.ok ? path : result.path);
        properties.set(key, result.schema);
      }
    }
    const required = new Set<string>();
    if (source.entries.has("required")) {
      const rawRequired = ownArrayItems(source.entries.get("required"), CONNECTOR_PARAMETER_LIMITS.properties);
      if (!rawRequired) return schemaFailure(`${path}.required`);
      for (const item of rawRequired) {
        if (typeof item !== "string" || !properties.has(item) || required.has(item)) return schemaFailure(`${path}.required`);
        required.add(item);
      }
    }
    if (source.entries.has("items") || source.entries.has("maxItems")
      || source.entries.has("minLength") || source.entries.has("maxLength")
      || source.entries.has("minimum") || source.entries.has("maximum") || enumValues) return schemaFailure(path);
    return { ok: true, schema: { type, properties, required } };
  }

  if (type === "array") {
    if (!source.entries.has("items") || source.entries.has("properties") || source.entries.has("required")
      || source.entries.has("minLength") || source.entries.has("maxLength")
      || source.entries.has("minimum") || source.entries.has("maximum") || enumValues) return schemaFailure(path);
    let maxItems: number | undefined;
    if (source.entries.has("maxItems")) {
      const rawMax = source.entries.get("maxItems");
      if (typeof rawMax !== "number" || !Number.isInteger(rawMax) || rawMax < 0
        || rawMax > CONNECTOR_PARAMETER_LIMITS.arrayItems) return schemaFailure(`${path}.maxItems`);
      maxItems = rawMax;
    }
    const items = parseSchema(source.entries.get("items"), `${path}.items`, depth + 1, count);
    if (!items.ok || !items.schema) return schemaFailure(items.ok ? path : items.path);
    return { ok: true, schema: { type, items: items.schema, ...(maxItems === undefined ? {} : { maxItems }) } };
  }

  if (source.entries.has("items") || source.entries.has("properties") || source.entries.has("required")
    || source.entries.has("maxItems")) return schemaFailure(path);

  if (type === "string") {
    if (source.entries.has("minimum") || source.entries.has("maximum")) return schemaFailure(path);
    const minLength = source.entries.get("minLength");
    const maxLength = source.entries.get("maxLength");
    if ((minLength !== undefined && (typeof minLength !== "number" || !Number.isInteger(minLength) || minLength < 0 || minLength > CONNECTOR_PARAMETER_LIMITS.stringLength))
      || (maxLength !== undefined && (typeof maxLength !== "number" || !Number.isInteger(maxLength) || maxLength < 0 || maxLength > CONNECTOR_PARAMETER_LIMITS.stringLength))
      || (typeof minLength === "number" && typeof maxLength === "number" && minLength > maxLength)) return schemaFailure(path);
    return {
      ok: true,
      schema: {
        type,
        ...(enumValues ? { enum: enumValues } : {}),
        ...(typeof minLength === "number" ? { minLength } : {}),
        ...(typeof maxLength === "number" ? { maxLength } : {}),
      },
    };
  }

  if (type === "number" || type === "integer") {
    if (source.entries.has("minLength") || source.entries.has("maxLength")) return schemaFailure(path);
    const minimum = source.entries.get("minimum");
    const maximum = source.entries.get("maximum");
    if ((minimum !== undefined && (typeof minimum !== "number" || !Number.isFinite(minimum)))
      || (maximum !== undefined && (typeof maximum !== "number" || !Number.isFinite(maximum)))
      || (typeof minimum === "number" && typeof maximum === "number" && minimum > maximum)) return schemaFailure(path);
    return {
      ok: true,
      schema: {
        type,
        ...(enumValues ? { enum: enumValues } : {}),
        ...(typeof minimum === "number" ? { minimum } : {}),
        ...(typeof maximum === "number" ? { maximum } : {}),
      },
    };
  }

  if (type === "boolean") {
    if (source.entries.has("minLength") || source.entries.has("maxLength")
      || source.entries.has("minimum") || source.entries.has("maximum")) return schemaFailure(path);
    return { ok: true, schema: { type, ...(enumValues ? { enum: enumValues } : {}) } };
  }

  return schemaFailure(path);
}

function isEmptyContract(contract: unknown): boolean {
  if (contract === undefined) return true;
  const entries = ownEntries(contract, 1);
  return entries.ok && entries.entries.size === 0;
}

function parseInputContract(contract: unknown): ParseResult {
  if (contract === undefined || (isPlainObject(contract) && Reflect.ownKeys(contract).length === 0)) {
    return { ok: true, schema: null };
  }
  const result = parseSchema(contract, "$", 0, { value: 0 });
  if (!result.ok || !result.schema || result.schema.type !== "object") return schemaFailure(result.ok ? "$" : result.path);
  return result;
}

function validateValue(value: unknown, schema: ParsedSchema, path: string, depth: number): ValidationResult {
  if (depth > CONNECTOR_PARAMETER_LIMITS.depth) return fail("LIMIT_EXCEEDED", path);
  if (!matchesType(value, schema.type)) return fail("TYPE_MISMATCH", path);

  if (schema.type === "object") {
    const actual = ownEntries(value, CONNECTOR_PARAMETER_LIMITS.properties);
    if (!actual.ok) return fail("LIMIT_EXCEEDED", path);
    for (const key of actual.entries.keys()) {
      if (!schema.properties.has(key)) return fail("UNKNOWN_PROPERTY", path);
    }
    for (const key of schema.required) {
      if (!actual.entries.has(key)) return fail("REQUIRED", propertyPath(path, key));
    }
    for (const [key, propertyValue] of actual.entries) {
      const propertySchema = schema.properties.get(key);
      if (!propertySchema) return fail("UNKNOWN_PROPERTY", path);
      const result = validateValue(propertyValue, propertySchema, propertyPath(path, key), depth + 1);
      if (!result.ok) return result;
    }
    return success;
  }

  if (schema.type === "array") {
    const items = ownArrayItems(value, CONNECTOR_PARAMETER_LIMITS.arrayItems);
    if (!items) return fail("LIMIT_EXCEEDED", path);
    if (schema.maxItems !== undefined && items.length > schema.maxItems) return fail("OUT_OF_RANGE", path);
    for (let index = 0; index < items.length; index += 1) {
      const result = validateValue(items[index], schema.items, `${path}[${index}]`, depth + 1);
      if (!result.ok) return result;
    }
    return success;
  }

  if (schema.type === "string") {
    const actual = value as string;
    const length = [...actual].length;
    if (length > CONNECTOR_PARAMETER_LIMITS.stringLength) return fail("LIMIT_EXCEEDED", path);
    if ((schema.minLength !== undefined && length < schema.minLength)
      || (schema.maxLength !== undefined && length > schema.maxLength)) return fail("OUT_OF_RANGE", path);
  }
  if (schema.type === "integer" && !Number.isSafeInteger(value)) return fail("TYPE_MISMATCH", path);
  if (schema.type === "number" || schema.type === "integer") {
    const actual = value as number;
    if ((schema.minimum !== undefined && actual < schema.minimum)
      || (schema.maximum !== undefined && actual > schema.maximum)) return fail("OUT_OF_RANGE", path);
  }
  if (schema.enum && !schema.enum.some((item) => item === value)) return fail("ENUM_MISMATCH", path);
  return success;
}

/** Validate an input contract against the supported, data-only schema subset. */
export function validateInputContract(inputContract: unknown): ValidationResult {
  try {
    const parsed = parseInputContract(inputContract);
    return parsed.ok ? success : fail("INVALID_CONTRACT", parsed.path);
  } catch {
    return fail("INVALID_CONTRACT");
  }
}

/** Validate JSON parameters against a previously registered input contract. */
export function validateConnectorParameters(inputContract: unknown, parameters: unknown): ValidationResult {
  try {
    const parsed = parseInputContract(inputContract);
    if (!parsed.ok) return fail("INVALID_CONTRACT", parsed.path);
    const parameterEntries = ownEntries(parameters, CONNECTOR_PARAMETER_LIMITS.properties);
    if (!parameterEntries.ok) return fail("INVALID_PARAMETERS");
    if (parsed.schema === null) return parameterEntries.entries.size === 0 ? success : fail("UNKNOWN_PROPERTY");
    return validateValue(parameters, parsed.schema, "$", 0);
  } catch {
    return fail(isEmptyContract(inputContract) ? "INVALID_PARAMETERS" : "INVALID_CONTRACT");
  }
}
