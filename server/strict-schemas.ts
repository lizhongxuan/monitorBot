import type { FastifyInstance, RouteOptions } from "fastify";

// Fastify's Ajv defaults to removeAdditional, which silently drops unknown
// fields. createMonitorApp turns that off; this hook also closes every
// top-level body/querystring/params object schema that does not say otherwise,
// so an unknown field is a 400 on every route. Nested objects keep their own
// rules (some carry free-form payloads on purpose).
export const AJV_OPTIONS = { customOptions: { removeAdditional: false as const } };

const PARTS = ["body", "querystring", "params"] as const;

export function closeRouteSchema(route: Pick<RouteOptions, "schema">): string[] {
  const closed: string[] = [];
  const schema = route.schema as Record<string, unknown> | undefined;
  if (!schema) return closed;
  for (const part of PARTS) {
    const s = schema[part] as Record<string, unknown> | undefined;
    if (s && s.type === "object" && !("additionalProperties" in s)) {
      schema[part] = { ...s, additionalProperties: false };
      closed.push(part);
    }
  }
  return closed;
}

// A write route without a body schema takes no fields: an absent body or {}
// passes, anything else is a 400 instead of being ignored.
async function noBodyFields(request: { body: unknown }, reply: { code(n: number): { send(b: unknown): unknown } }) {
  const body = request.body;
  if (body === undefined || body === null) return;
  if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).length)
    return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "此接口不接受请求字段" } });
}

export function rejectUnknownFields(app: FastifyInstance, onRouteSchema?: (route: string, parts: string[], schema: unknown) => void) {
  app.addHook("onRoute", route => {
    const parts = closeRouteSchema(route);
    const methods = [route.method].flat();
    const writes = methods.some(m => ["POST", "PUT", "PATCH", "DELETE"].includes(m));
    if (writes && !(route.schema as Record<string, unknown> | undefined)?.body) {
      const existing = route.preValidation ? [route.preValidation].flat() : [];
      route.preValidation = [...existing, noBodyFields] as NonNullable<RouteOptions["preValidation"]>;
      parts.push("empty-body");
    }
    onRouteSchema?.(methods.join(",") + " " + route.url, parts, route.schema);
  });
}
