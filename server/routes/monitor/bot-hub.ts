import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { mainBotId } from "../../monitor/tasks.ts";
import { appendAudit, idempotent, maskToolText, requestActor, SECRET, storeScope } from "./shared.ts";
import { randomUUID } from "node:crypto";
import { ownedApp, providers, type AppServer, type Provider } from "./app-connections.ts";
import { native, NativeHttpError, refuse } from "./native-bots.ts";
import { clean, key, stamp, stateOf, validId } from "./task-model.ts";
import { cadence } from "../../../web/monitor/src/watch-state.ts";
import { routineOutcomes } from "./routine-outcome.ts";
import type {
  AppConnection,
  AppDirectory,
  Credential,
  Routine,
  Timing,
} from "../../../web/monitor/src/bot-hub-contract.ts";

type Fields = Record<string, unknown>;
type Local = { origin: string; bot: string };
const bad = (message = "请检查填写的内容。"): never => refuse(400, message);
const stale = (): never => refuse(409, "内容已变化，请刷新后再操作。");
function fields(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) return bad();
  return value as Fields;
}
function required(value: unknown, length: number) {
  if (typeof value !== "string" || !value.trim() || value.length > length || value.includes("\0")) return bad();
  return value;
}
function label(value: unknown, length: number) {
  const text = required(value, length).trim();
  if (SECRET.test(text)) return bad("请移除名称或任务内容里的密码、验证码或密钥。");
  return text;
}

type Catalog = { cards: { slug: string; label: string; blurb: string; noAuth?: boolean }[]; configured: boolean };
type Inventory = {
  services: Record<
    string,
    { connected: boolean; pending: boolean; status: string; accounts?: { id: string; status: string }[] }
  >;
  credentialStore?: string;
  configured: boolean;
  inventoryComplete?: boolean;
};
function singleAccount(service: Inventory["services"][string] | undefined) {
  const account = service?.accounts?.length === 1 && service.accounts[0];
  return service?.connected && account && validId(account.id) && account.status.toLowerCase() === "active"
    ? account.id
    : undefined;
}
const appServers = async (origin: string) => (await native<{ servers: AppServer[] }>(origin, "mcp/servers")).servers;
function directIdentity(entry: AppServer): string {
  const raw = entry.accountId ?? entry.workspaceId ?? entry.subject ?? entry.user ?? entry.email ?? "";
  return typeof raw === "string" ? raw.trim() : "";
}
function directCards(servers: AppServer[], bot: string): AppConnection[] {
  return providers.map((p) => {
    const owned = servers.filter((s) => ownedApp(s, p, bot));
    const entry = owned[0];
    const status =
      owned.length > 1 || (entry && !entry.enabled)
        ? "unknown"
        : entry?.auth === "signed-in"
          ? "connected"
          : entry
            ? "pending"
            : "available";
    return {
      slug: p.slug,
      label: p.label,
      blurb: p.blurb,
      direct: true,
      status,
      ...(entry && status !== "unknown"
        ? { accountRef: key(bot, p.slug, entry.name, status, directIdentity(entry)) }
        : {}),
    };
  });
}

export async function directory({ origin, bot }: Local): Promise<AppDirectory> {
  const [catalog, servers] = await Promise.all([
    native<Catalog>(origin, "connectors/catalog").catch(() => null),
    appServers(origin).catch(() => null),
  ]);
  if (!servers && !catalog?.configured) return refuse(503, "暂时无法读取应用连接，请重试。");
  const direct = servers ? directCards(servers, bot) : [];
  // A self-hosted catalog includes examples that cannot start OAuth on this device.
  if (!catalog?.configured)
    return { apps: direct, configured: false, incomplete: !catalog, manage: origin + "/?connect=apps" };
  const inventory = await native<Inventory>(origin, "connectors/connected").catch(() => null);
  const incomplete =
    !inventory ||
    inventory.inventoryComplete === false ||
    inventory.credentialStore === "unavailable" ||
    catalog.configured !== inventory.configured;
  const services = new Map(Object.entries(inventory?.services ?? {}));
  const apps = new Map<string, AppConnection>();
  // The catalog may be a partial page. Preserve connected services even then.
  for (const { slug, label, blurb, noAuth } of [
    ...catalog.cards,
    ...[...services.keys()].map((slug) => ({ slug, label: slug, blurb: "", noAuth: false })),
  ]) {
    if (!validId(slug) || noAuth || apps.has(slug)) continue;
    const service = services.get(slug);
    const status = service?.connected
      ? "connected"
      : incomplete
        ? "unknown"
        : service?.pending
          ? "pending"
          : service && /expired|revoked|failed/i.test(service.status)
            ? "expired"
            : "available";
    const account = !incomplete && singleAccount(service);
    apps.set(slug, {
      slug,
      label: clean(label, 80) || slug,
      blurb: clean(blurb, 150),
      status,
      ...(account ? { accountRef: key(slug, account) } : {}),
    });
  }
  for (const item of direct) {
    const existing = apps.get(item.slug);
    if (!existing || (existing.status !== "connected" && existing.status !== "pending") || item.status === "connected")
      apps.set(item.slug, item);
  }
  return {
    apps: [...apps.values()],
    configured: !!catalog.configured,
    incomplete: incomplete || !servers,
    manage: origin + "/?connect=apps",
  };
}
const opening = new Set<string>();
async function directConnect({ origin, bot }: Local, provider: Provider, body: Fields) {
  const lock = key(origin, bot, provider.slug);
  if (opening.has(lock)) return refuse(409, "正在处理这个应用的连接，请稍后刷新。");
  opening.add(lock);
  let added = "";
  try {
    const all = await appServers(origin);
    const card = directCards(all, bot).find((a) => a.slug === provider.slug)!;
    const entry = all.find((s) => ownedApp(s, provider, bot));
    if (card.status === "unknown") return stale();
    if (body.action === "disconnect") {
      if (!entry || !card.accountRef || card.accountRef !== body.accountRef) return stale();
      // Removing this single-purpose entry also forgets its OAuth record and any pending flow.
      await native(origin, "mcp/servers/" + entry.name, {}, "DELETE");
      return { ok: true };
    }
    if (body.action !== "authorize" || card.status === "connected") return stale();
    const name = entry?.name ?? "mb_" + provider.slug + "_" + randomUUID().replaceAll("-", "").slice(0, 16);
    const path = "mcp/servers/" + name;
    if (!entry) {
      // Add never binds a bot, so leave it disabled until the owner binding is present.
      const spec = { url: provider.url, type: "http", apps: false };
      await native(origin, "mcp/servers", { name, ...spec, enabled: false });
      added = path;
      const saved = await native<{ servers: AppServer[] }>(origin, path, { ...spec, enabled: true, bot }, "PUT");
      if (!saved.servers.some((s) => s.name === name && s.enabled && ownedApp(s, provider, bot))) return stale();
    }
    const { auth } = await native<{ auth: { authorizationUrl: string; phase: string } }>(
      origin,
      path + "/sign-in",
      {},
      "POST",
      30000,
    );
    const url = URL.parse(auth?.authorizationUrl);
    if (
      !url ||
      auth.phase !== "waiting" ||
      url.origin !== provider.login ||
      url.username ||
      url.password ||
      !url.searchParams.get("state") ||
      !url.searchParams.get("code_challenge")
    )
      return refuse(502, "没有取得有效的授权地址，请重新连接。");
    added = "";
    return { url: url.href };
  } catch (err) {
    if (err instanceof NativeHttpError && err.upstreamStatus !== 409)
      return refuse(503, provider.label + " 暂时无法开始授权，请稍后重试。");
    throw err;
  } finally {
    if (added) await native(origin, added, {}, "DELETE").catch(() => undefined);
    opening.delete(lock);
  }
}

export async function connect(local: Local, body: Fields) {
  const { slug } = body;
  if (!validId(slug)) return bad();
  if (body.direct === true) {
    const provider = providers.find((p) => p.slug === slug);
    if (!provider) return bad();
    return directConnect(local, provider, body);
  }
  if (body.action === "disconnect") {
    const inventory = await native<Inventory>(local.origin, "connectors/connected");
    const account = singleAccount(inventory.services[slug]);
    if (
      !inventory.configured ||
      inventory.inventoryComplete === false ||
      inventory.credentialStore === "unavailable" ||
      !account ||
      body.accountRef !== key(slug, account)
    )
      return stale();
    const result = await native<{ removed: number }>(
      local.origin,
      "connectors/" + slug + "/accounts/" + account,
      {},
      "DELETE",
    );
    if (result.removed !== 1) return stale();
    return { ok: true };
  }
  if (body.action !== "authorize") return bad();
  const list = await directory(local);
  const app = list.apps.find((a) => a.slug === slug);
  if (
    !list.configured ||
    list.incomplete ||
    !app ||
    app.direct ||
    !["available", "expired", "pending"].includes(app.status)
  )
    return stale();
  const { url } = await native<{ url: string }>(local.origin, "connectors/" + slug + "/authorize", {});
  const link = URL.parse(url);
  if (
    !link ||
    link.protocol !== "https:" ||
    link.username ||
    link.password ||
    link.port ||
    !(link.hostname === "composio.dev" || link.hostname.endsWith(".composio.dev"))
  )
    return refuse(502, "未取得有效的授权地址。");
  return { url: link.href };
}

type Item = { id: string; bots: string[] | "all"; source: string; lastUsedAt?: number };
type Login = Item & { site: string; username: string; hosts: string[]; exactHost: boolean };
type Key = Item & { name: string };
type Vault = { logins: Login[]; secrets: Key[] };
const readVault = ({ origin }: Local) => native<Vault>(origin, "vault");
function masked(user: string) {
  const chars = Array.from(user);
  return chars.length < 3 ? "***" : chars[0] + "•••" + chars.slice(chars.length > 5 ? -2 : -1).join("");
}
export function ownCredentials(data: Vault, bot: string): Credential[] {
  const own = (item: Item) =>
    validId(item.id) &&
    ["settings", "card"].includes(item.source) &&
    Array.isArray(item.bots) &&
    item.bots.length === 1 &&
    item.bots[0] === bot;
  return [
    ...data.logins.filter(own).map((l) => ({
      kind: "login" as const,
      id: l.id,
      name: (l.exactHost ? l.hosts.join("、") : l.site) || l.site,
      account: masked(l.username),
      used: stamp(l.lastUsedAt) ? l.lastUsedAt : null,
    })),
    ...data.secrets.filter(own).map((k) => ({
      kind: "secret" as const,
      id: k.id,
      name: maskToolText(k.name),
      account: "",
      used: stamp(k.lastUsedAt) ? k.lastUsedAt : null,
    })),
  ];
}
const nameKey = (name: string) =>
  name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
async function changeCredential(local: Local, body: Fields) {
  const { kind, action, id } = body;
  if (kind !== "login" && kind !== "secret") return bad();
  const path = kind === "login" ? "logins" : "vault/secrets";
  const data = await readVault(local);
  const { origin, bot } = local;
  if (action === "create") {
    const value = required(body.value, 4096);
    const name = label(body.name, kind === "login" ? 253 : 80);
    // OpenMausBot's create is an upsert. Never let Add replace a saved value or merge bot grants.
    if (kind === "login") {
      const site = name.toLowerCase();
      if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(site))
        return bad("请只填登录域名，例如 github.com。");
      const username = required(body.username, 254).trim();
      if (data.logins.some((l) => l.hosts.includes(site) && l.username.toLowerCase() === username.toLowerCase()))
        return refuse(409, "该账户已有登录信息，请在原记录中更换密码。");
      await native(origin, path, { site, username, password: value, exactHost: true, bots: [bot] });
    } else {
      if (!nameKey(name) || Buffer.byteLength(value) > 4096) return bad("请填写可识别的名称，密钥最长 4096 字节。");
      if (data.secrets.some((s) => nameKey(s.name) === nameKey(name)))
        return refuse(409, "已有同名密钥，请更换名称或更新原记录。");
      await native(origin, path, { name, value, bots: [bot] });
    }
  } else {
    if (!validId(id) || !ownCredentials(data, bot).some((c) => c.kind === kind && c.id === id)) return stale();
    if (action === "remove") await native(origin, path + "/" + id, {}, "DELETE");
    else if (action === "replace") {
      const value = required(body.value, 4096);
      if (kind === "secret" && Buffer.byteLength(value) > 4096) return bad("密钥最长 4096 字节。");
      await native(origin, path + "/" + id, kind === "login" ? { password: value } : { value }, "PATCH");
    } else return bad();
  }
  return { ok: true };
}

type Plan = {
  id: string;
  name: string;
  prompt: string;
  target: string;
  groupId?: string;
  botId: string;
  botIds?: string[];
  updatedAt: number;
  schedule: Fields;
  enabled: boolean;
  nextRunAt?: number;
  heldFor?: string;
  access?: string;
  runOn: string;
  checks?: unknown[];
  attachments?: unknown[];
  resultsThreadId?: string;
  sourceThreadId?: string;
};
type Run = {
  id?: string;
  errorCode?: string;
  errorParams?: {why?:string; count?:number};
  skipped?: {count?:number; behind?:string};
  botId: string;
  routineId: string;
  groupId?: string;
  scheduledFor: number;
  startedAt?: number;
  finishedAt?: number;
  status: string;
  output?: string;
  error?: string;
  attention?: string;
};
type ScheduleData = { routines: Plan[]; runs: Run[] };
function timing(s: Fields): Timing | null {
  if (s.type === "once" && stamp(s.at)) return { type: "once", at: s.at };
  if (
    s.type === "daily" &&
    typeof s.time === "string" &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(s.time) &&
    Array.isArray(s.weekdays) &&
    s.weekdays.length > 0 &&
    new Set(s.weekdays).size === s.weekdays.length &&
    s.weekdays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
  )
    return { type: "daily", time: s.time, weekdays: s.weekdays };
  return null;
}
function scheduleLabel(schedule: Fields) {
  if (schedule.type !== "interval") return "自定义计划";
  const minutes = schedule.everyMinutes;
  if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes <= 0) return "间隔任务";
  const limited = schedule.window || schedule.endsAt ||
    (Array.isArray(schedule.weekdays) && schedule.weekdays.length < 7);
  return (limited ? "指定时段 · " : "") + cadence(minutes * 60);
}
export function routineList(data: ScheduleData, bot: string): Routine[] {
  return data.routines
    .filter(
      (p) =>
        p.botId === bot &&
        p.target === "bot" &&
        !p.groupId &&
        !p.botIds?.some((b) => b !== bot) &&
        validId(p.id) &&
        stamp(p.updatedAt) &&
        p.runOn === "maus",
    )
    .map((p) => {
      const history = routineOutcomes(data.runs
        .filter((r) => !r.groupId && r.botId === bot && r.routineId === p.id && stamp(r.scheduledFor))
        .sort((a, b) => b.scheduledFor - a.scheduledFor));
      const runs = history
        .slice(0, 20)
        .map(({run:r,code,message}) => ({
          time: r.finishedAt ?? r.startedAt ?? r.scheduledFor,
          state: stateOf(r.status),
          result: code && code!=="failed" && code!=="missed" ? message! : maskToolText(r.error || r.attention || r.output || message || ""),
        }));
      // Never flatten complex schedules, checks, or attachments into an ordinary time selector.
      const safe =
        !p.attachments?.length &&
        !p.checks?.length &&
        maskToolText(p.prompt) === p.prompt &&
        maskToolText(p.name) === p.name;
      return {
        id: p.id,
        name: maskToolText(p.name),
        prompt: maskToolText(p.prompt),
        schedule: safe && p.prompt.length <= 4000 && p.name.length <= 80 ? timing(p.schedule) : null,
        frequency: scheduleLabel(p.schedule),
        revision: p.updatedAt,
        enabled: p.enabled,
        held: !!p.heldFor,
        limited: p.access === "read-and-draft",
        ...(history[0]?.label ? {lastIssue:history[0].label} : {}),
        next: p.enabled && !p.heldFor && stamp(p.nextRunAt) ? p.nextRunAt : null,
        runs,
      };
    })
    .sort((a, b) => (a.next ?? Infinity) - (b.next ?? Infinity));
}
async function routines({ origin, bot }: Local) {
  return { items: routineList(await native<ScheduleData>(origin, "routines"), bot) };
}
async function changeRoutine(local: Local, body: Fields) {
  const { action, id } = body;
  const { origin, bot } = local;
  const current = action === "create" ? undefined : (await routines(local)).items.find((p) => p.id === id);
  if (action !== "create" && (!current || current.revision !== body.revision)) return stale();
  const path = current ? "routines/" + current.id : "routines";
  if (action === "create" || action === "edit") {
    if (current?.held) return stale();
    if (current && !current.schedule) return bad("请在原应用中编辑这项复杂计划。");
    const schedule = timing(fields(body.schedule));
    if (!schedule || (schedule.type === "once" && schedule.at <= Date.now())) return bad("请选择将来的时间。");
    const draft = { name: label(body.name, 80), prompt: label(body.prompt, 4000), schedule };
    if (current) await native(origin, path, draft, "PATCH");
    else
      await native(origin, "routines", {
        ...draft,
        botId: bot,
        runOn: "maus",
        target: "bot",
        enabled: true,
        access: "read-and-draft",
      });
  } else if (current && action === "remove") await native(origin, path, {}, "DELETE");
  else if (current && (action === "resume" || action === "pause")) {
    if (current.held || current.enabled === (action === "resume")) return stale();
    if (action === "resume" && current.schedule?.type === "once" && current.schedule.at <= Date.now())
      return bad("原定时间已过，请先编辑时间。");
    await native(origin, path, { enabled: action === "resume" }, "PATCH");
  } else return bad();
  return { ok: true };
}

const text = { type: "string" };
const requestIdSchema = { type: "string", format: "uuid" };
const actionBody = (action: string, properties: Fields) => ({
  type: "object",
  additionalProperties: false,
  required: ["action", "requestId", ...Object.keys(properties)],
  properties: { action: { const: action }, requestId: requestIdSchema, ...properties },
});
const credentialTarget = { kind: { enum: ["login", "secret"] }, id: text };
const routineTarget = { id: text, revision: { type: "integer", minimum: 0 } };
const draft = {
  name: text,
  prompt: text,
  schedule: {
    type: "object",
    additionalProperties: false,
    required: ["type"],
    properties: {
      type: { enum: ["daily", "once"] },
      at: { type: "integer" },
      time: text,
      weekdays: { type: "array", maxItems: 7, items: { type: "integer", minimum: 0, maximum: 6 } },
    },
  },
};
const schemas = {
  credentials: {
    oneOf: [
      actionBody("create", { kind: { const: "login" }, name: text, username: text, value: text }),
      actionBody("create", { kind: { const: "secret" }, name: text, value: text }),
      actionBody("replace", { ...credentialTarget, value: text }),
      actionBody("remove", credentialTarget),
    ],
  },
  routines: {
    oneOf: [
      actionBody("create", draft),
      actionBody("edit", { ...draft, ...routineTarget }),
      ...["pause", "resume", "remove"].map((action) => actionBody(action, routineTarget)),
    ],
  },
};

// Only the owner of the personal installation may see the machine-wide app inventory.
// Do not accept an origin, a target bot, permissions or raw upstream options from a client.
export function registerBotHub(routes: FastifyInstance, config: AppConfig, db: MonitorDatabase) {
  const base = "/api/monitor/bot-config/";
  async function local(request: FastifyRequest): Promise<Local> {
    const actor = requestActor(request);
    const origin = config.localTaskOrigin;
    if (!config.personal || actor.authMode !== "local") return refuse(403, "仅本机主人可管理这些设置。");
    if (!origin) return refuse(409, "请先连接本机助手服务。");
    const bot = await db.transaction(storeScope(actor), (tx) => mainBotId(tx, origin));
    if (!validId(bot)) return refuse(409, "请先在 Bot 设置中创建主 Bot。");
    return { origin, bot };
  }
  routes.get(base + "access", async (req) => {
    const owner = await local(req);
    const { bot } = await native<{
      bot: {
        id: string;
        approvalMode?: string;
        autoApprove?: boolean;
        alwaysAllow?: unknown[];
        browser?: boolean;
        browserProfile?: string;
        computer?: string | null;
      };
    }>(owner.origin, "bots/" + owner.bot + "?messages=0");
    if (bot.id !== owner.bot) return stale();
    return {
      ask: bot.approvalMode === "ask" && !bot.autoApprove && !bot.alwaysAllow?.length,
      browser:
        bot.browser === false
          ? "未开启"
          : bot.browser === true && bot.browserProfile === "guest"
            ? "访客模式"
            : "未确认",
      computer: bot.computer === "local" ? "使用本机" : bot.computer === null ? "未指定" : "未确认",
    };
  });
  routes.get(base + "connectors", async (req) => directory(await local(req)));
  routes.post(
    base + "connectors",
    {
      bodyLimit: 1024,
      schema: {
        body: {
          oneOf: [
            actionBody("authorize", { slug: text, direct: { type: "boolean" } }),
            actionBody("disconnect", { slug: text, direct: { type: "boolean" }, accountRef: text }),
          ],
        },
      },
    },
    async (req) => {
      const body = fields(req.body);
      const actor = requestActor(req);
      const result = await connect(await local(req), body);
      // Authorization URLs can contain transient secrets. Do not put them in the operation ledger.
      await db.transaction(storeScope(actor), (tx) =>
        appendAudit(tx, actor, {
          action: "bot.connectors." + body.action,
          details: { service: body.slug, direct: body.direct },
          objectType: "assistant",
          objectId: "main",
          outcome: "SUCCEEDED",
        }),
      );
      return result;
    },
  );
  routes.get(base + "credentials", async (req) => {
    const owner = await local(req);
    return { items: ownCredentials(await readVault(owner), owner.bot) };
  });
  // Only the local owner's native routines. The library never needs prompts,
  // run output, or a second copy of the conversation schedules.
  routes.get(base + "routine-monitors", async (req) => {
    const {items}=await routines(await local(req));
    return {items:items.filter(r=>r.schedule?.type!=="once" || r.next || r.schedule.at>Date.now())
      .map(({id,name,frequency,schedule,enabled,held,next,revision,lastIssue})=>({id,name,frequency,schedule,enabled,held,next,revision,lastIssue}))};
  });
  routes.get(base + "routines", async (req) => {
    const owner = await local(req);
    const data = await routines(owner);
    const scope = storeScope(requestActor(req));
    const briefs = await db.transaction(scope, async tx => (await tx.query(
      `SELECT id,title,watch_state->'brief'->>'at' AS at,status='PAUSED' AS paused
         FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
          AND status IN ('DONE','PAUSED') AND watch_state->'brief'->>'bot'=$4 ORDER BY created_at DESC`,
      [scope.organizationId,scope.projectId,scope.userId,owner.bot])).rows);
    return briefs.length ? {...data,briefs} : data;
  });
  for (const area of ["credentials", "routines"] as const) {
    routes.post(base + area, { bodyLimit: 24576, schema: { body: schemas[area] } }, async (req, reply) => {
      const owner = await local(req);
      const body = fields(req.body);
      const requestId = required(body.requestId, 36);
      if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(requestId)) return bad();
      const actor = requestActor(req);
      const result = await db.transaction(storeScope(actor), async (tx) => {
        // Serialize the preflight check and write. Never persist a password or a digest of it.
        await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["bot-hub:" + area]);
        if ((await mainBotId(tx, owner.origin)) !== owner.bot) return stale();
        return idempotent(
          tx,
          {
            requestId,
            operationType: "bot." + area,
            body:
              area === "credentials"
                ? { bot: owner.bot, action: body.action, kind: body.kind, id: body.id }
                : { bot: owner.bot, body },
          },
          async () => {
            const result = await (area === "credentials" ? changeCredential : changeRoutine)(owner, body);
            await appendAudit(tx, actor, {
              action: "bot." + area + "." + body.action,
              objectType: "assistant",
              objectId: "main",
              outcome: "SUCCEEDED",
            });
            return { status: 200, body: result };
          },
        );
      });
      return reply.code(result.status).send(result.body);
    });
  }
}
