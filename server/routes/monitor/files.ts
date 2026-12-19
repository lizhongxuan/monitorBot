import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import {
  changeLabel,
  describeFile,
  findFiles,
  listFiles,
  storeAttachment,
  versionContent,
  type FileFilter,
  type PickFile,
} from "../../monitor/conversation-files.ts";
import type { ChatAttachment } from "../../../web/monitor/src/chat-contract.ts";
import type { FileChange } from "../../../web/monitor/src/file-contract.ts";
import { requestActor, storeScope } from "./shared.ts";

const uuid = { type: "string", format: "uuid" };
const key = { type: "string", pattern: "^[a-z0-9-]{1,140}$" };
const params = { type: "object", required: ["id"], properties: { id: key } };
const query = (extra: object = {}) => ({
  type: "object",
  additionalProperties: false,
  properties: { chat: uuid, ...extra },
});
const attachment = {
  type: "object",
  required: ["name", "mime", "data"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: 255 },
    mime: { type: "string", maxLength: 120, pattern: "^[a-zA-Z0-9./+_-]*$" },
    data: { type: "string", minLength: 4, maxLength: 11184812 },
  },
};

// Registered inside the same role and cache hooks as task downloads.
export function fileRoutes(routes: FastifyInstance, database: MonitorDatabase, config: AppConfig) {
  const tx = <T>(req: Parameters<typeof requestActor>[0], work: (t: StoreTransaction) => Promise<T>) =>
    database.transaction(storeScope(requestActor(req)), work);
  routes.get<{ Querystring: FileFilter }>(
    "/api/monitor/files",
    {
      schema: {
        querystring: query({
          q: { type: "string", maxLength: 200 },
          view: { enum: ["recent", "starred", "archived"] },
          source: { enum: ["mine", "delivery"] },
          before: { type: "string", pattern: "^[0-9-]{10}T[0-9:.]{12}Z[|][a-z0-9-]{1,140}$" },
        }),
      },
    },
    (req) => tx(req, (t) => listFiles(t, req.query))
  );
  routes.get<{ Params: { id: string }; Querystring: PickFile }>(
    "/api/monitor/files/:id/versions",
    {
      schema: {
        params,
        querystring: query({
          id: key,
          deliveryId: uuid,
          index: { type: "integer", minimum: 0, maximum: 9999 },
          task: uuid,
          version: { type: "integer", minimum: 1 },
          path: { type: "string", maxLength: 300 },
        }),
      },
    },
    (req) =>
      tx(req, async (t) => {
        const { selected, rows } = await findFiles(
          t,
          req.params.id === "resolve"
            ? req.query
            : { group: req.params.id, ...(req.query.chat ? { chat: req.query.chat } : {}) }
        );
        return { selected: selected.id, items: rows.map(describeFile) };
      })
  );
  routes.get<{ Params: { id: string }; Querystring: { chat?: string } }>(
    "/api/monitor/file-versions/:id/content",
    {
      schema: { params, querystring: query() },
    },
    async (req, reply) => {
      const file = await tx(req, (t) => versionContent(t, config.workspaceRoot, req.params.id, req.query.chat));
      if (file.mime) reply.header("X-File-Mime", file.mime);
      return reply
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
        .header("X-File-Digest", file.digest)
        .header("Content-Disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(file.name))
        .type("application/octet-stream")
        .send(file.bytes);
    }
  );
  routes.post<{ Body: { requestId: string; chat?: string; file: ChatAttachment } }>(
    "/api/monitor/files/import",
    {
      bodyLimit: 12 * 1024 * 1024,
      schema: {
        body: {
          type: "object",
          required: ["requestId", "file"],
          additionalProperties: false,
          properties: { requestId: uuid, chat: uuid, file: attachment },
        },
      },
    },
    (req) =>
      tx(req, async (t) => ({
        id: "a-" + (await storeAttachment(t, req.body.chat ?? null, "import:" + req.body.requestId, req.body.file)),
      }))
  );
  routes.patch<{
    Params: { id: string };
    Body: { chat?: string; requestId: string; change: FileChange; revision: number };
  }>(
    "/api/monitor/files/:id",
    {
      schema: {
        params,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["requestId", "revision", "change"],
          properties: {
            requestId: uuid,
            chat: uuid,
            revision: { type: "integer", minimum: 0, maximum: 2147483646 },
            change: {
              type: "object",
              additionalProperties: false,
              minProperties: 1,
              maxProperties: 1,
              properties: {
                alias: { type: "string", maxLength: 60, pattern: "^[^\\u0000-\\u001f/\\\\]*$" },
                starred: { type: "boolean" },
                archived: { type: "boolean" },
              },
            },
          },
        },
      },
    },
    (req) =>
      tx(req, (t) => changeLabel(t, req.params.id, req.body.chat, req.body.change, req.body.revision, req.body.requestId))
  );
}
