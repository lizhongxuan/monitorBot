import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { registerBotHub } from "./bot-hub.ts";
import { mainBotId } from "../../monitor/tasks.ts";
import { editBotConfig, readBotConfig } from "../../monitor/bot-settings.ts";
import { offTools, switchable, residentNames, toolLabel } from "../../monitor/tool-prefs.ts";
import { enabled, native } from "./native-bots.ts";
import { validId } from "./task-model.ts";
import { errorBody, requestActor, SECRET, storeScope } from "./shared.ts";
import type { BotEdit, SkillRow } from "../../../web/monitor/src/bot-config-contract.ts";

const keys = (t: StoreTransaction) => [t.scope.organizationId, t.scope.projectId, t.scope.userId];
const scope = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const guid = { type: "string", format: "uuid" };
const patchSchema = {
  type: "object",
  minProperties: 1,
  additionalProperties: false,
  properties: {
    upkeep: { type: "boolean" },
    frequency: { type: "string", enum: ["night", "week"] },
    idleDays: { type: "integer", enum: [0, 3, 5, 7, 14] },
    voice: { type: "string", maxLength: 300, pattern: "^[^\\u0000]*$" },
    identity: { type: "string", maxLength: 300, pattern: "^[^\\u0000]*$" },
  },
};

type Skill = { name: string; description: string; enabled: boolean; origin?: string; requiredTools?: unknown };
const origins: Record<string, string> = {
  private: "主 Bot",
  library: "技能库",
  project: "项目",
  native: "本机执行器",
  imported: "本机导入",
  "all-bots": "共享技能",
};
async function skillState(tx: StoreTransaction) {
  const off = new Set((await offTools(tx)).map((t) => t.tool));
  const known = new Set([...switchable().map((t) => t.name), ...residentNames()]);
  return (required: unknown, restriction: string): Pick<SkillRow, "requirements" | "state" | "reason"> => {
    const declared = Array.isArray(required) && required.every((t) => typeof t === "string");
    const requirements = declared
      ? required.filter((t) => known.has(t)).sort((a, b) => Number(off.has(b)) - Number(off.has(a)))
      : [];
    const blocked = requirements.filter((t) => off.has(t));
    const reason = restriction || (blocked.length ? "已关闭工具 · " + blocked.map(toolLabel).join("、") : "");
    if (reason) return { requirements, state: "blocked", reason };
    if (!declared || requirements.length !== required.length)
      return { requirements, state: "unknown", reason: "已启用，工具依赖未确认" };
    return {
      requirements,
      state: "ready",
      reason: requirements.length ? "可用，需用" + requirements.map(toolLabel).join("、") : "可用",
    };
  };
}

// Registered inside the owner-only my-settings plugin, including its internal-caller veto.
export function registerBotConfig(routes: FastifyInstance, config: AppConfig, db: MonitorDatabase) {
  registerBotHub(routes,config,db);
  const base = "/api/monitor/bot-config";
  const personal = (request: Parameters<typeof requestActor>[0]) =>
    !!config.personal && requestActor(request).authMode === "local";
  routes.get(base, async (request) =>
    db.transaction(storeScope(requestActor(request)), (tx) => readBotConfig(tx, personal(request))),
  );
  routes.post<{ Body: BotEdit }>(
    base,
    {
      preValidation: async (request, reply) => {
        const b = request.body;
        const fields = b?.action === "save" ? ["patch", "revision"] : b?.action === "undo" ? ["runId"] : [];
        if (
          !b ||
          typeof b !== "object" ||
          Object.keys(b).some((k) => !["action", "requestId", ...fields].includes(k)) ||
          fields.some((k) => !Object.hasOwn(b, k)) ||
          (b.action === "save" &&
            (!Number.isSafeInteger(b.revision) ||
              !b.patch ||
              typeof b.patch !== "object" ||
              Array.isArray(b.patch) ||
              Object.entries(b.patch).some(
                ([k, v]) =>
                  !Object.hasOwn(patchSchema.properties, k) ||
                  (k === "upkeep"
                    ? typeof v !== "boolean"
                    : k === "idleDays"
                      ? !Number.isInteger(v)
                      : typeof v !== "string"),
              )))
        )
          return reply.code(400).send(errorBody("INVALID_REQUEST", "请核对配置项。"));
        if (b.action === "save" && b.patch.identity && SECRET.test(b.patch.identity))
          return reply.code(400).send(errorBody("INVALID_REQUEST", "请先移除身份里的密码、密钥或令牌。"));
        if (b.action === "save" && b.patch.voice && SECRET.test(b.patch.voice))
          return reply.code(400).send(errorBody("INVALID_REQUEST", "请先移除风格里的密码、密钥或令牌。"));
      },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["requestId", "action"],
          properties: {
            action: { type: "string", enum: ["save", "manual", "undo"] },
            requestId: guid,
            revision: { type: "integer", minimum: 0 },
            runId: guid,
            patch: patchSchema,
          },
        },
      },
    },
    async (request) =>
      db.transaction(storeScope(requestActor(request)), async (tx) => {
        await editBotConfig(tx, request.body);
        return readBotConfig(tx, personal(request));
      }),
  );
  routes.get(base + "/overview", async (request) =>
    db.transaction(storeScope(requestActor(request)), async (tx) => {
      const values = keys(tx);
      const {
        rows: [counts],
      } = await tx.query(
        `SELECT
      (SELECT count(*)::int FROM monitor_preferences WHERE ${scope} AND status='active') AS memories,
      count(*) FILTER (WHERE kind='source')::int AS sources,count(*) FILTER (WHERE kind='channel')::int AS channels
      FROM monitor_plugins WHERE ${scope} AND status='ACTIVE'`,
        values,
      );
      const tools = switchable(),
        off = new Set((await offTools(tx)).map((t) => t.tool));
      return { ...counts, total: tools.length, on: tools.filter((t) => !off.has(t.name)).length };
    }),
  );
  routes.get(base + "/idle", async (request) =>
    db.transaction(storeScope(requestActor(request)), async (tx) => {
      const r = await tx.query<{ days: number }>(
        `SELECT idle_days AS days FROM monitor_bot_settings WHERE ${scope}`,
        keys(tx),
      );
      return { days: r.rows[0]?.days ?? 5 };
    }),
  );
  routes.get(base + "/skills", async (request) =>
    db.transaction(storeScope(requestActor(request)), async (tx) => {
      return monitorSkills(tx);
    }),
  );
  routes.get(base + "/daily", async (request, reply) => {
    const actor = requestActor(request),
      origin = config.localTaskOrigin;
    if (!origin || !enabled(config, actor)) return { items: [], note: "当前没有可读取的本机助手服务。" };
    const member = storeScope(actor);
    try {
      return await dailySkills(db, member, origin);
    } catch {
      return reply.code(503).send(errorBody("UPSTREAM_UNAVAILABLE", "暂时读不到主 Bot 的技能，请检查本机助手服务。"));
    }
  });
}

export async function monitorSkills(tx: StoreTransaction) {
  const state = await skillState(tx);
  const checks = await tx.query<{
    id: string;
    name: string;
    version: number;
    domain: string;
    description: string;
    status: string;
    required: unknown;
    content: boolean;
  }>(
    `SELECT id,name,version,business_domain AS domain,object_type AS description,status,scope->'requiredTools' AS required,
        length(btrim(skill_content))>0 AND length(btrim(source_ref))>0 AS content
        FROM capabilities WHERE organization_id=$1 AND project_id=$2 AND source_type='SKILL' AND status<>'DRAFT'
        ORDER BY name,id`,
    keys(tx).slice(0, 2),
  );
  return checks.rows.map((s): SkillRow => ({
    id: s.id,
    name: s.name,
    version: s.version,
    origin: s.domain ? "能力目录 · " + s.domain : "能力目录",
    description: s.description,
    ...state(
      s.required ?? [],
      !["ACTIVE", "AVAILABLE"].includes(s.status) ? "能力目录标记为受限或停用" : !s.content ? "缺少核验说明或引用" : "",
    ),
  }));
}
export async function dailySkills(db: MonitorDatabase, member: ReturnType<typeof storeScope>, origin: string) {
  const id = await db.transaction(member, (tx) => mainBotId(tx, origin));
  if (!validId(id)) return { items: [], note: "创建主 Bot 后可查看日常技能。" };
  const data = await native<{ skills: Skill[] }>(origin, "bots/" + id + "/skills");
  if (!Array.isArray(data.skills)) throw Error();
  const items = await db.transaction(member, async (tx) => {
    if ((await mainBotId(tx, origin)) !== id) throw Error();
    const state = await skillState(tx);
    return data.skills.map((s): SkillRow => {
      if (typeof s.name !== "string" || typeof s.enabled !== "boolean") throw Error();
      const origin = s.origin || "private";
      return {
        id: origin + "/" + s.name,
        name: s.name,
        description: String(s.description ?? "").slice(0, 300),
        origin: Object.hasOwn(origins, origin) ? origins[origin]! : "本机",
        ...state(s.requiredTools, s.enabled ? "" : "已停用"),
      };
    });
  });
  return { items };
}
