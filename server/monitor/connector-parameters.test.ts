import { describe, expect, it } from "vitest";
import {
  CONNECTOR_PARAMETER_LIMITS,
  validateConnectorParameters,
  validateInputContract,
} from "./connector-parameters.ts";

describe("connector parameter contract validation", () => {
  it("accepts a nested object and array contract from the supported subset", () => {
    const contract = {
      type: "object",
      required: ["release"],
      properties: {
        release: {
          type: "object",
          required: ["channel", "builds"],
          properties: {
            channel: { type: "string", enum: ["canary", "stable"], minLength: 1, maxLength: 20 },
            builds: { type: "array", maxItems: 3, items: { type: "integer", minimum: 1, maximum: 99 } },
            dryRun: { type: "boolean" },
          },
        },
      },
    };

    expect(validateInputContract(contract)).toEqual({ ok: true });
    expect(validateConnectorParameters(contract, {
      release: { channel: "stable", builds: [8, 9], dryRun: false },
    })).toEqual({ ok: true });
  });

  it("accepts an absent or empty contract only for an empty parameter object", () => {
    expect(validateInputContract(undefined)).toEqual({ ok: true });
    expect(validateConnectorParameters(undefined, {})).toEqual({ ok: true });
    expect(validateConnectorParameters({}, {})).toEqual({ ok: true });
    expect(validateConnectorParameters(undefined, { source: "release" })).toEqual({
      ok: false,
      path: "$",
      code: "UNKNOWN_PROPERTY",
    });
  });

  it.each([
    null,
    [],
    { properties: {} },
    { type: "string" },
    { type: "object", pattern: ".*" },
    { type: "object", additionalProperties: true },
    { type: "object", properties: { query: { type: "string", pattern: "secret" } } },
    { type: "object", properties: { query: { type: "string", $ref: "#/query" } } },
    { type: "object", required: ["missing"], properties: {} },
    { type: "object", properties: { run: { type: "string", default: "value" } } },
    { type: "object", properties: { values: { type: "array" } } },
  ])("rejects malformed or unsupported input contracts: %j", (contract) => {
    expect(validateInputContract(contract)).toMatchObject({ ok: false, code: "INVALID_CONTRACT" });
  });

  it("rejects missing required properties, wrong types, and range violations", () => {
    const contract = {
      type: "object",
      required: ["name", "count"],
      properties: {
        name: { type: "string", minLength: 2, maxLength: 8 },
        count: { type: "integer", minimum: 1, maximum: 4 },
      },
    };

    expect(validateConnectorParameters(contract, { count: 2 })).toEqual({
      ok: false,
      path: "$.name",
      code: "REQUIRED",
    });
    expect(validateConnectorParameters(contract, { name: 123, count: 2 })).toEqual({
      ok: false,
      path: "$.name",
      code: "TYPE_MISMATCH",
    });
    expect(validateConnectorParameters(contract, { name: "ok", count: 0 })).toEqual({
      ok: false,
      path: "$.count",
      code: "OUT_OF_RANGE",
    });
    expect(validateConnectorParameters(contract, { name: "ok", count: 1.5 })).toEqual({
      ok: false,
      path: "$.count",
      code: "TYPE_MISMATCH",
    });
  });

  it("rejects undeclared parameters and enum values", () => {
    const contract = {
      type: "object",
      properties: { mode: { type: "string", enum: ["read", "write"] } },
    };

    expect(validateConnectorParameters(contract, { mode: "read", injected: true })).toEqual({
      ok: false,
      path: "$",
      code: "UNKNOWN_PROPERTY",
    });
    expect(validateConnectorParameters(contract, { mode: "admin" })).toEqual({
      ok: false,
      path: "$.mode",
      code: "ENUM_MISMATCH",
    });
  });

  it("enforces bounded recursion, schema properties, arrays, and strings", () => {
    const tooDeep: Record<string, unknown> = { type: "string" };
    let nested = tooDeep;
    for (let index = 0; index <= CONNECTOR_PARAMETER_LIMITS.depth; index += 1) {
      const next = { type: "object", properties: { child: nested } };
      nested = next;
    }
    expect(validateInputContract(nested)).toMatchObject({ ok: false, code: "INVALID_CONTRACT" });

    const tooManyProperties = Object.fromEntries(Array.from({ length: CONNECTOR_PARAMETER_LIMITS.properties + 1 }, (_, index) => [
      `field${index}`,
      { type: "boolean" },
    ]));
    expect(validateInputContract({ type: "object", properties: tooManyProperties })).toMatchObject({
      ok: false,
      code: "INVALID_CONTRACT",
    });

    const arrayContract = { type: "object", properties: { values: { type: "array", items: { type: "string" } } } };
    expect(validateConnectorParameters(arrayContract, {
      values: Array.from({ length: CONNECTOR_PARAMETER_LIMITS.arrayItems + 1 }, () => "x"),
    })).toMatchObject({ ok: false, code: "LIMIT_EXCEEDED" });

    const stringContract = { type: "object", properties: { value: { type: "string" } } };
    expect(validateConnectorParameters(stringContract, {
      value: "x".repeat(CONNECTOR_PARAMETER_LIMITS.stringLength + 1),
    })).toMatchObject({ ok: false, code: "LIMIT_EXCEEDED" });
  });

  it("returns secret-safe failures without echoing input values or unknown keys", () => {
    const secretValue = "do-not-return-this-secret-value";
    const result = validateConnectorParameters({
      type: "object",
      properties: { credential: { type: "integer" } },
    }, { credential: secretValue });

    expect(result).toEqual({ ok: false, path: "$.credential", code: "TYPE_MISMATCH" });
    expect(JSON.stringify(result)).not.toContain(secretValue);
    const unknown = validateConnectorParameters({ type: "object", properties: {} }, { [secretValue]: secretValue });
    expect(unknown).toEqual({ ok: false, path: "$", code: "UNKNOWN_PROPERTY" });
    expect(JSON.stringify(unknown)).not.toContain(secretValue);
  });
});
