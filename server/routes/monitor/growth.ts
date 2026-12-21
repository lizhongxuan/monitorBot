import { weeklyReceipts } from "../../monitor/weekly-receipts.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../../config.ts";
import { localGrowth } from "../../monitor/growth.ts";
import { localScope } from "../../monitor/personal.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { errorBody, requestActor } from "./shared.ts";

export function registerGrowth(
  app: FastifyInstance,
  profile: NonNullable<AppConfig["personal"]>,
  db: MonitorDatabase,
  automatic: boolean,
) {
  const schedule = localGrowth(profile, db);
  const owner = localScope(profile);
  const path = "/api/monitor/growth";
  const check = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    const actor = requestActor(request);
    if (
      actor.authMode !== "local" ||
      request.headers["x-monitor-internal"] !== undefined ||
      actor.userId !== owner.userId ||
      actor.projectId !== owner.projectId ||
      actor.organizationId !== owner.organizationId
    )
      return reply.code(403).send(errorBody("FORBIDDEN", "只允许本人查看或暂停成长评测。"));
  };
  app.get<{Querystring:{weekly?:string}}>(path, { preHandler: check }, async request =>
    request.query.weekly==="1" ? db.transaction(owner,tx=>weeklyReceipts(tx)) : schedule.view());
  app.post<{ Body: { enabled: boolean } }>(
    path,
    {
      preHandler: check,
      preValidation: async (request, reply) => {
        if (typeof request.body?.enabled !== "boolean")
          return reply.code(400).send(errorBody("INVALID_REQUEST", "请指定是否启用自动评测。"));
      },
      schema: {
        body: {
          type: "object",
          properties: { enabled: { type: "boolean" } },
          required: ["enabled"],
          additionalProperties: false,
        },
      },
    },
    async (request) => schedule.setEnabled(request.body.enabled),
  );

  if (!automatic) return;
  let timer: NodeJS.Timeout;
  const checkDue = () => {
    void schedule.tick().catch(() => app.log.warn("成长评测暂不可用"));
  };
  app.addHook("onListen", async () => {
    timer = setTimeout(() => {
      checkDue();
      timer = setInterval(checkDue, 60_000).unref();
    }, 5000).unref();
  });
  app.addHook("onClose", async () => {
    clearTimeout(timer);
    schedule.stop();
  });
}
