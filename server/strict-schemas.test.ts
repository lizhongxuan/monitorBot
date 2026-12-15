import { describe, expect, it } from "vitest";
import type { AppConfig } from "./config.ts";
import { createMonitorApp } from "./main.ts";
import type { MonitorDatabase } from "./monitor/store/database.ts";
import { closeRouteSchema } from "./strict-schemas.ts";

describe("unknown request fields", () => {
  it("closes only top-level object schemas that do not decide for themselves", () => {
    const route = { schema: { body: { type: "object", properties: { a: { type: "object", properties: {} } } },
      querystring: { type: "object", additionalProperties: true, properties: {} } } };
    expect(closeRouteSchema(route)).toEqual(["body"]);
    expect(route.schema.body).toMatchObject({ additionalProperties: false });
    expect(route.schema.body.properties.a).not.toHaveProperty("additionalProperties");
    expect(route.schema.querystring.additionalProperties).toBe(true);
  });

  it("every registered route rejects unknown top-level fields", async () => {
    const open: string[] = [];
    for (const extra of [{}, { localTaskOrigin: "http://127.0.0.1:1" }]) {
      const app = await createMonitorApp({ database: {} as MonitorDatabase, webRoot: "/nonexistent",
        onRouteSchema: (route, parts, schema) => {
          const s = schema as Record<string, { type?: string; additionalProperties?: unknown }> | undefined;
          for (const part of ["body", "querystring", "params"] as const)
            if (s?.[part]?.type === "object" && s[part]!.additionalProperties !== false) open.push(route + " " + part);
          if (/^(POST|PATCH|PUT|DELETE)/.test(route) && !s?.body && !parts.includes("empty-body")) open.push(route + " body");
        },
        config: { nodeEnv: "test", host: "127.0.0.1", port: 1, databaseUrl: "x", localFixtureAuth: true, sessionSecret: "x".repeat(40),
          botApiRateLimit: 1, botApiRateWindowMs: 1000, ...extra } as AppConfig });
      await app.ready();
      await app.close();
    }
    expect(open).toEqual([]);
  });
});
