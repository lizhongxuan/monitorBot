import { controlLocalCase, retryPendingDisplay } from "../../monitor/local-deliveries.ts";
import { registerMergeDemoRoutes } from "./merge-demo.ts";
import { registerBotConfig } from "./bot-config.ts";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { changeMySetting, mySettings, tryPlugin } from "../../monitor/my-settings.ts";
import { answerAsk, listAsks, openAsk, requestInstall } from "../../monitor/setting-asks.ts";
import { disablePlugin, enablePlugin, getPlugin, pluginMonitors, saveCredentials } from "../../monitor/plugins.ts";
import { turnOff, turnOn } from "../../monitor/tool-prefs.ts";
import { liveChanges, openRevokeCard, revocableMine } from "../../monitor/revoke.ts";
import { ensureMainSession } from "../../monitor/tasks.ts";
import { REVOKE_PROMPT } from "../../../web/monitor/src/revoke-contract.ts";
import { denyRole, errorBody, requestActor, requestDigest, requireRoles, storeScope } from "./shared.ts";
import { strictKeys } from "./tasks.ts";
import { withSourceWatches } from "./github-watch.ts";

type Deps = { config: AppConfig; database: MonitorDatabase };
const uuid = { type: "string", format: "uuid" };
const pluginId = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[a-z][a-z0-9_-]{1,39}$" } } };
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";

/**
 * D8-D10 for the owner: 「我的设置」, moni's asks (等你决定 cards), plugin keys and trial reads, the tool switch.
 * Every write here is the owner's own click in the local browser (personal mode: the local cookie). A Bot's in-process
 * request is refused outright (定法 22, red line 16: only the owner turns a tool on, starts a plugin, answers a card).
 */
export async function registerMySettingsRoutes(app: FastifyInstance, { config, database }: Deps) {
  await app.register(async routes => {
    routes.addHook("preHandler", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (request.headers["x-monitor-internal"] !== undefined) return reply.code(403).send(errorBody("FORBIDDEN", "只有主人能用这些接口"));
      const actor = requestActor(request);
      if (!requireRoles(actor, "operator", "admin", "reviewer"))
        return denyRole(database, actor, reply, { action: "my_settings.access", objectType: "setting" });
    });
    registerBotConfig(routes,config,database);
    registerMergeDemoRoutes(routes,config,database);
    const tx = <T>(request: Parameters<typeof requestActor>[0], work: (tx: StoreTransaction) => Promise<T>) =>
      database.transaction(storeScope(requestActor(request)), work);
    const scope = (request: Parameters<typeof requestActor>[0]) => storeScope(requestActor(request));

    routes.post<{Params:{id:string}}>("/api/monitor/local-deliveries/:id/displayed", {
      schema:{params:{type:"object",required:["id"],properties:{id:uuid}},
        body:{type:"object",additionalProperties:false,maxProperties:0}}
    },async(request,reply)=>{
      if (requestActor(request).authMode!=="local" || config.personal!=="local")
        return reply.code(403).send(errorBody("FORBIDDEN","仅本机可确认展示。"));
      await tx(request,t=>retryPendingDisplay(t,request.params.id));
      return {ok:true};
    });

    routes.post<{Params:{id:string};Body:{revision:number;generation:number;action:"allow"|"stop"|"decline";folder?:string}}>("/api/monitor/local-cases/:id", {
      preValidation:strictKeys(["revision","generation","action","folder"]),
      schema:{params:{type:"object",required:["id"],properties:{id:uuid}},
        body:{type:"object",additionalProperties:false,required:["revision","generation","action"],properties:{
          revision:{type:"integer",minimum:0},generation:{type:"integer",minimum:0},
          action:{type:"string",enum:["allow","stop","decline"]},folder:{type:"string",minLength:1,maxLength:4096}
        }}}
    },async(request,reply)=>{
      if(requestActor(request).authMode!=="local"||config.personal!=="local")
        return reply.code(403).send(errorBody("FORBIDDEN","只有本机主人能决定是否跟进。"));
      const {revision,generation,action,folder}=request.body;
      await tx(request,t=>controlLocalCase(t,request.params.id,revision,generation,action,folder));
      return {ok:true};
    });

    routes.get("/api/monitor/my-settings", async request => tx(request, async t => {
      const settings = await mySettings(t);
      if (!requireRoles(requestActor(request), "admin")) return settings;
      return { ...settings, plugins: await withSourceWatches(t, settings.plugins) };
    }));
    // Only an explicit owner edit. Never accept an actor, a range, or an approval flag from the page.
    // Check the union before AJV can coerce null to 0, e.g. when clearing quiet hours.
    const validSetting = (v: unknown) => v === null || Number.isSafeInteger(v) ||
      (!!v && typeof v === "object" && Object.keys(v).length === 2 &&
        "start" in v && typeof v.start === "string" && v.start.length === 5 &&
        "end" in v && typeof v.end === "string" && v.end.length === 5);
    routes.post<{ Body: { key: string; original: unknown; value: unknown } }>("/api/monitor/my-settings/change", {
      preValidation: [strictKeys(["key", "original", "value"]), async (request, reply) => {
        const body = request.body;
        if (!body || typeof body.key !== "string" || !validSetting(body.original) || !validSetting(body.value))
          return reply.code(400).send(errorBody("INVALID_REQUEST", "请核对设置值。"));
      }],
      schema: { body: { type: "object", additionalProperties: false, required: ["key", "original", "value"],
        properties: { key: { type: "string", minLength: 1, maxLength: 120 }, original: {}, value: {} } } },
    }, async (request, reply) => {
      const { key, original, value } = request.body;
      const result = await tx(request, t => changeMySetting(t, key, original, value));
      if (!result || result.kind === "ask")
        return reply.code(409).send(errorBody("STALE_SETTING", "这项设置已变化，请核对最新状态后再改。"));
      if (result.kind === "refused") return reply.code(400).send(errorBody("INVALID_REQUEST", result.reason));
      return result;
    });

    routes.get("/api/monitor/setting-asks", async request => tx(request, async t => ({ items: await listAsks(t, { history: true }) })));

    routes.post<{ Params: { id: string }; Body: { yes: boolean } }>("/api/monitor/setting-asks/:id/answer", {
      preValidation: strictKeys(["yes"]),
      schema: { params: { type: "object", required: ["id"], properties: { id: uuid } },
        body: { type: "object", additionalProperties: false, required: ["yes"], properties: { yes: { type: "boolean" } } } },
    }, async request => {
      const out = await tx(request, t => answerAsk(t, request.params.id, request.body.yes));
      // No keys to fill: the trial read follows at once on the same card.
      if (out.trialNeeded && !out.ask.needs.length) {
        const tried = await tryPlugin(database, scope(request), config.sessionSecret, out.trialNeeded);
        return { notice: tried.trial.ok ? "已装上，试读读到了。" : `试读没读到：${tried.trial.reason}`, ask: (await tx(request, t => listAsks(t))).find(a => a.id === out.ask.id) ?? out.ask };
      }
      return { notice: out.notice, ask: out.ask };
    });

    // D9: the keys, filled here only, sealed with the server secret; then one trial read (定法 20 stage 2 -> 3a/3b).
    routes.post<{ Params: { id: string }; Body: { keys: Record<string, string> } }>("/api/monitor/plugins/:id/credentials", {
      preValidation: strictKeys(["keys"]),
      schema: { params: pluginId, body: { type: "object", additionalProperties: false, required: ["keys"], properties: {
        keys: { type: "object", maxProperties: 5, additionalProperties: { type: "string", minLength: 1, maxLength: 4000 } } } } },
    }, async request => {
      await tx(request, t => saveCredentials(t, config.sessionSecret, request.params.id, request.body.keys));
      const tried = await tryPlugin(database, scope(request), config.sessionSecret, request.params.id);
      return { ok: tried.trial.ok, status: tried.plugin, read: tried.trial.count, reason: tried.trial.reason || null };
    });

    routes.post<{ Params: { id: string } }>("/api/monitor/plugins/:id/trial", { schema: { params: pluginId } }, async request => {
      const tried = await tryPlugin(database, scope(request), config.sessionSecret, request.params.id);
      return { ok: tried.trial.ok, status: tried.plugin, read: tried.trial.count, reason: tried.trial.reason || null };
    });

    // D9 + red line 12: installing from the page is still the install card (each time), never a direct write.
    routes.post<{ Body: { manifest: unknown } }>("/api/monitor/plugins", {
      preValidation: strictKeys(["manifest"]),
      schema: { body: { type: "object", additionalProperties: false, required: ["manifest"], properties: { manifest: { type: "object" } } } },
    }, async (request, reply) => {
      const out = await tx(request, t => requestInstall(t, request.body.manifest, {}));
      if (out.kind === "refused") return reply.code(400).send(errorBody("INVALID_MANIFEST", out.reason));
      return out;
    });

    // 定法 19, the owner on the page: no monitor reads it -> stop now; some do -> the row asks once (confirm); then stop.
    routes.post<{ Params: { id: string }; Body: { confirm?: boolean } }>("/api/monitor/plugins/:id/disable", {
      preValidation: strictKeys(["confirm"]),
      schema: { params: pluginId, body: { type: "object", additionalProperties: false, properties: { confirm: { type: "boolean" } } } },
    }, async (request, reply) => tx(request, async t => {
      const p = await getPlugin(t, request.params.id);
      if (!p) return reply.code(404).send(errorBody("NOT_FOUND", "没有这个插件。"));
      const monitors = await pluginMonitors(t, p);
      if (monitors.length && request.body?.confirm !== true)
        return reply.code(409).send({ ...errorBody("NEEDS_CONFIRM", `会有 ${monitors.length} 条监控不再提醒：${monitors.join("、")}。`), monitors });
      return disablePlugin(t, p.id, "owner", null);
    }));

    // 定法 19: starting again. A source with the same manifest and keys needs no card and is tried first; a channel
    // sending again changes who is notified: its card.
    routes.post<{ Params: { id: string } }>("/api/monitor/plugins/:id/enable", { schema: { params: pluginId } }, async (request, reply) => {
      const p = await tx(request, t => getPlugin(t, request.params.id));
      if (!p) return reply.code(404).send(errorBody("NOT_FOUND", "没有这个插件。"));
      if (p.kind === "channel") {
        const askId = await tx(request, t => openAsk(t, { kind: "channel.enable", objectKey: p.id, categories: ["notify.recipients.change"],
          title: `再发到${p.name}`, payload: { manifest: p.manifest, effect: `之后要告诉你的事又会发一份到${p.name}` } }));
        return { card: askId, notice: `再发到${p.name}是改通知对象，要你在卡上点头。` };
      }
      await tx(request, t => enablePlugin(t, p.id, { ok: false, count: 0, reason: "等试读", sample: [] }));
      const tried = await tryPlugin(database, scope(request), config.sessionSecret, p.id);
      return { ok: tried.trial.ok, status: tried.plugin, reason: tried.trial.reason || null };
    });

    // D10: the one switch. Off: anyone's narrowing (here, the owner). On: only the owner, only here.
    routes.post<{ Params: { name: string }; Body: { off: boolean } }>("/api/monitor/tools/:name/switch", {
      preValidation: strictKeys(["off"]),
      schema: { params: { type: "object", required: ["name"], properties: { name: { type: "string", pattern: "^[a-z][a-z0-9_]{1,47}$" } } },
        body: { type: "object", additionalProperties: false, required: ["off"], properties: { off: { type: "boolean" } } } },
    }, async request => tx(request, async t => request.body.off ? turnOff(t, request.params.name, "owner", null) : turnOn(t, request.params.name, "owner")));

    // 定法 14 / D10: 「撤回」 on a row opens the one revoke card in the main session, with that row pinned and picked.
    routes.post<{ Body: { key: string } }>("/api/monitor/my-settings/revoke", {
      preValidation: strictKeys(["key"]),
      schema: { body: { type: "object", additionalProperties: false, required: ["key"], properties: { key: { type: "string", minLength: 1, maxLength: 300 } } } },
    }, async (request, reply) => tx(request, async t => {
      // Memory line L1 (re-check §3): a memory row's key too must be one of this member's live changes; another member's
      // key, or one changed since, opens no card.
      const mine = (await (/^preference:/.test(request.body.key) ? liveChanges(t) : revocableMine(t))).find(c => c.key === request.body.key);
      if (!mine) return reply.code(409).send(errorBody("GONE", "这一项后来又改过了，或已经撤回了。"));
      const chatId = await ensureMainSession(t);
      const turnId = randomUUID(), requestId = "mine-revoke-" + turnId;
      await t.query(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'READY',$9)`, [...owner(t), chatId, turnId, requestId, requestDigest(["mine-revoke", request.body.key, turnId]),
        `撤回「${(mine?.what ?? "这条偏好").slice(0, 80)}」`, REVOKE_PROMPT]);
      const card = await openRevokeCard(t, { chatId, turnId, pin: request.body.key });
      if (!card) return reply.code(409).send(errorBody("GONE", "这一项已经不能撤回了。"));
      await t.query(`UPDATE monitor_chats SET updated_at=clock_timestamp() WHERE ${scoped} AND id=$4`, [...owner(t), chatId]);
      return { chatId, cardId: card };
    }));
  });
}
