import type { FastifyInstance } from "fastify";

import type { AppConfig } from "../config.ts";
import { actorFromRequest, clearSession, fixtureIdentities, fixtureIdentityFor, publicActor, setFixtureSession } from "../monitor/auth.ts";

export async function registerAuthRoutes(app: FastifyInstance, config: AppConfig): Promise<void> {
  app.get("/api/monitor/auth/options", async () => ({
    fixtureLoginEnabled: config.localFixtureAuth && config.nodeEnv !== "production",
    identities: config.localFixtureAuth && config.nodeEnv !== "production"
      ? fixtureIdentities.map(({ id, displayName, roles }) => ({ id, displayName, roles }))
      : [],
  }));

  app.post<{ Body: { identityId?: string } }>("/api/monitor/fixture-login", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["identityId"],
        properties: { identityId: { type: "string", minLength: 1, maxLength: 64 } },
      },
    },
  }, async (request, reply) => {
    if (!config.localFixtureAuth || config.nodeEnv === "production") {
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: "登录方式不可用", requestId: request.id } });
    }
    const identity = fixtureIdentityFor(request.body.identityId);
    if (!identity) return reply.code(400).send({ error: { code: "INVALID_FIXTURE_IDENTITY", message: "无效的合成身份", requestId: request.id } });
    const actor = setFixtureSession(reply, config, identity);
    return { actor: publicActor(actor), csrfToken: actor.csrfToken };
  });

  app.get("/api/monitor/session", async (request) => {
    const actor = actorFromRequest(request);
    return { actor: publicActor(actor), csrfToken: actor.csrfToken };
  });

  app.post("/api/monitor/logout", async (_request, reply) => {
    clearSession(reply);
    return reply.code(204).send();
  });
}
