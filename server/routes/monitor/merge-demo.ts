import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { requestActor, storeScope } from "./shared.ts";
import { strictKeys } from "./tasks.ts";
import { mergeDemo, decideMergeDemo } from "../../monitor/merge-demo.ts";
import type { DemoDecision } from "../../../web/monitor/src/merge-demo-contract.ts";

const uuid = { type: "string", format: "uuid" };
const params = { type: "object", required: ["chat"], properties: { chat: uuid } };
const column = { type: "string", minLength: 1, maxLength: 40 };
const body = {
  type: "object",
  additionalProperties: false,
  required: ["action", "revision"],
  properties: {
    action: { type: "string", enum: ["observe", "stop", "adopt", "try", "edit", "confirm"] },
    revision: { type: "integer", minimum: 0 },
    session: uuid,
    evidence: { type: "array", minItems: 2, maxItems: 2, items: uuid },
    options: {
      type: "object",
      additionalProperties: false,
      required: ["groupBy", "latestBy", "sourceFirst"],
      properties: { groupBy: column, latestBy: column, sourceFirst: { type: "boolean" } },
    },
    files: {
      type: "array",
      minItems: 2,
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "data"],
        properties: { name: { type: "string", minLength: 1, maxLength: 255 }, data: { type: "string", minLength: 1 } },
      },
    },
  },
};
// Registered inside the owner-only settings scope. No bot or background interface.
export function registerMergeDemoRoutes(app: FastifyInstance, config: AppConfig, database: MonitorDatabase) {
  const path = "/api/monitor/merge-demo/:chat";
  function local(request: FastifyRequest) {
    const actor = requestActor(request);
    if (config.personal !== "local" || actor.authMode !== "local")
      throw Object.assign(new Error("只有本机主人能操作合表示范。"), { statusCode: 403 });
    return storeScope(actor);
  }
  app.get<{ Params: { chat: string } }>(path, { schema: { params } }, async (req) =>
    database.transaction(local(req), (tx) => mergeDemo(tx, req.params.chat)),
  );
  app.post<{ Params: { chat: string }; Body: DemoDecision }>(
    path,
    {
      bodyLimit: 12 * 1024 * 1024,
      preValidation: strictKeys(Object.keys(body.properties)),
      schema: { params, body },
    },
    async (req) => database.transaction(local(req), (tx) => decideMergeDemo(tx, req.params.chat, req.body)),
  );
}
