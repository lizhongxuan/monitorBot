// D8-D10: moni's own asks that wait on the owner (等你决定). Each says in plain words what will happen, by category
// (定法 16, written from templates, never by a model, red line 18), and its buttons use this change's verb. One ask
// is one thing from start to end (定法 20, red line 17): installing a plugin moves through its stages (ask -> key ->
// fail | done) on the same row, so the 等你决定 number never jumps. Answering is the owner's own click (an owner-only
// route); no Bot can answer, and a sub-Bot cannot open one either.
import { randomUUID } from "node:crypto";
import type { StoreTransaction } from "./store/types.ts";
import { appendAudit } from "./store/repositories.ts";
import { changeSetting, SETTINGS, showSeconds, type SettingKey } from "./settings.ts";
import { disablePlugin, enablePlugin, getPlugin, manifestHash, pluginFacts, pluginMonitors, upgradeCategories, validateManifest, writeApproved, type Manifest } from "./plugins.ts";
import { toolLabel, turnOn } from "./tool-prefs.ts";
import type { SettingAskView } from "../../web/monitor/src/my-settings-contract.ts";

export type AskKind = SettingAskView["kind"];
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const fail = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** 定法 16: one "会怎样" line per category, from a template. */
export const CATEGORY: Readonly<Record<string, { head: string; what: string }>> = Object.freeze({
  "alert.criteria.change": { head: "会改告警结果", what: "会改哪些情况提醒你：" },
  "notify.recipients.change": { head: "会改提醒发到哪", what: "提醒发到哪会变：" },
  "access.widen": { head: "会多给权限", what: "会多给权限：" },
  "budget.raise": { head: "会多花钱", what: "每天最多会多花：" },
});

interface AskRow { id: string; kind: AskKind; object_key: string; categories: string[]; title: string; payload: Record<string, unknown>; source_words: string | null;
  stage: SettingAskView["stage"]; reason: string | null; status: SettingAskView["status"]; gap_id: string | null; task_id: string | null; created_at: Date; resolved_at: Date | null }

/** Open an ask, or return the one already open for the same thing (one card per thing). */
export async function openAsk(tx: StoreTransaction, input: { kind: AskKind; objectKey: string; categories: string[]; title: string; payload: Record<string, unknown>;
  words?: string | null; gapId?: string | null; taskId?: string | null }): Promise<string> {
  const open = (await tx.query<{ id: string }>(`SELECT id FROM monitor_setting_asks WHERE ${scoped} AND kind=$4 AND object_key=$5 AND status='OPEN'`,
    [...owner(tx), input.kind, input.objectKey])).rows[0];
  if (open) {
    // The same thing asked again keeps its card; the newest words and numbers replace the old ones (still one thing).
    await tx.query(`UPDATE monitor_setting_asks SET payload=$5::jsonb, title=$6, source_words=coalesce($7, source_words) WHERE ${scoped} AND id=$4`,
      [...owner(tx), open.id, JSON.stringify(input.payload), input.title.slice(0, 120), input.words?.trim() ? input.words.trim().slice(0, 300) : null]);
    return open.id;
  }
  const id = randomUUID();
  await tx.query(`INSERT INTO monitor_setting_asks (organization_id,project_id,user_id,id,kind,object_key,categories,title,payload,source_words,gap_id,task_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7::text[],$8,$9::jsonb,$10,$11,$12)`,
    [...owner(tx), id, input.kind, input.objectKey.slice(0, 100), input.categories, input.title.slice(0, 120), JSON.stringify(input.payload),
      input.words?.trim() ? input.words.trim().slice(0, 300) : null, input.gapId ?? null, input.taskId ?? null]);
  await appendAudit(tx, { action: "setting.ask.opened", objectType: "setting_ask", objectId: id, outcome: "SUCCEEDED", details: { kind: input.kind, key: input.objectKey } });
  return id;
}

const verb: Record<AskKind, [string, string]> = {
  "budget.raise": ["调高", "先不改"], "cadence.change": ["改", "先不改"], "plugin.install": ["同意安装", "不装"], "plugin.upgrade": ["同意升级", "先不升级"],
  "channel.add": ["同意添加", "先不加"], "channel.enable": ["确认再发", "先不发"], "plugin.disable": ["确认停用", "先不停用"], "tool.blocked": ["打开它", "换个做法"],
};

function view(r: AskRow): SettingAskView {
  const p = r.payload;
  const lines: { head: string; text: string }[] = r.categories.map(c => ({ head: CATEGORY[c]?.what ?? "", text: String(p[`effect:${c}`] ?? p.effect ?? "") }));
  let said = "", facts: [string, string][] = [];
  let yes = verb[r.kind][0], no = verb[r.kind][1];
  switch (r.kind) {
    case "budget.raise": {
      const def = SETTINGS[p.key as SettingKey];
      said = `${r.source_words ? `你说「${r.source_words}」。` : ""}现在是${p.fromText}，改成${p.toText}。调高花钱上限，每次都要你点头。`;
      lines.splice(0, lines.length, { head: CATEGORY["budget.raise"]!.what, text: `${def?.name ?? ""}${p.fromText} → ${p.toText}` });
      facts = [["现在", String(p.fromText)], ["改成", String(p.toText)], ["能设的范围", `${p.range}（这台电脑设的上限）`], ["调低", "直接生效，不用问你"]];
      yes = `同意调到 ${String(p.toText).replace(/^每天 /, "")}`;
      break;
    }
    case "cadence.change":
      said = `${r.source_words ? `你说「${r.source_words}」。` : ""}「${p.name}」现在${p.fromText}查一次，改成${p.toText}。`;
      facts = [["现在", `${p.fromText}查一次`], ["改成", `${p.toText}查一次`], ["来源多久更新", showSeconds(Number(p.freshness))]];
      yes = `同意改成${p.toText}`;
      break;
    case "plugin.install": case "plugin.upgrade": case "channel.add": case "channel.enable": {
      const m = p.manifest as Manifest;
      facts = pluginFacts(m);
      said = r.kind === "channel.add" ? `以后要告诉你的事，也发一份到${m.provides.to ?? m.name}。只发要告诉你的事：告警、等你决定的卡、任务结果、自动改动的一行告知。只记在活动记录里的不发。`
        : r.kind === "channel.enable" ? `重新发到${m.name}：以后要告诉你的事又会发一份过去。`
        : r.kind === "plugin.upgrade" ? `${m.name} 插件从 v${p.fromVersion} 升到 v${m.version}。`
        : `装上后，moni 能读你 ${m.name} 上的${(m.provides.objects ?? []).join("、")}${p.gapTitle ? `，${p.gapTitle}就能建` : ""}。`;
      break;
    }
    case "plugin.disable": {
      const monitors = (p.monitors as string[] | undefined) ?? [];
      said = monitors.length ? `会有 ${monitors.length} 条监控不再提醒：${monitors.join("、")}。规则不删，它们会显示「数据中断」。` : `停用 ${p.name}。`;
      break;
    }
    case "tool.blocked":
      said = `${p.task ? `「${p.task}」` : "这个任务"}要用「${toolLabel(r.object_key)}」，这个工具你关了。要打开它，还是换个做法？`;
      facts = [["工具", `${toolLabel(r.object_key)}（${r.object_key}）`], ["打开它", "在「我的设置」里重新打开，任务接着做。以后 moni 和它派的子 Bot 都能用"],
        ["换个做法", "工具还关着，任务改用别的办法"]];
      break;
  }
  return { id: r.id, kind: r.kind, objectKey: r.object_key, title: r.title, categories: r.categories, lines: lines.filter(l => l.text),
    said, facts, words: r.source_words, stage: r.stage, reason: r.reason, status: r.status, yes, no,
    needs: r.kind === "plugin.install" || r.kind === "channel.add" || r.kind === "plugin.upgrade" ? ((p.manifest as Manifest).needs ?? []) : [],
    manifest: p.manifest ?? null, gapId: r.gap_id, taskId: r.task_id, createdAt: r.created_at.toISOString(), resolvedAt: r.resolved_at?.toISOString() ?? null };
}

export async function listAsks(tx: StoreTransaction, opts: { open?: boolean } = {}): Promise<SettingAskView[]> {
  const rows = (await tx.query<AskRow>(`SELECT id, kind, object_key, categories, title, payload, source_words, stage, reason, status, gap_id, task_id, created_at, resolved_at
      FROM monitor_setting_asks WHERE ${scoped} ${opts.open ? "AND status='OPEN'" : "AND (status='OPEN' OR resolved_at > clock_timestamp() - interval '2 days')"}
      ORDER BY created_at LIMIT 50`, [...owner(tx)])).rows;
  return rows.map(view);
}

async function lock(tx: StoreTransaction, id: string): Promise<AskRow> {
  const r = (await tx.query<AskRow>(`SELECT id, kind, object_key, categories, title, payload, source_words, stage, reason, status, gap_id, task_id, created_at, resolved_at
    FROM monitor_setting_asks WHERE ${scoped} AND id=$4 FOR UPDATE`, [...owner(tx), id])).rows[0] ?? fail(404, "这张卡不存在。");
  if (r.status !== "OPEN") fail(409, "这张卡已经答过了。");
  return r;
}
const close = (tx: StoreTransaction, id: string, status: "APPROVED" | "DECLINED", stage: SettingAskView["stage"] = "done", reason: string | null = null) =>
  tx.query(`UPDATE monitor_setting_asks SET status=$5, stage=$6, reason=$7, resolved_at=clock_timestamp() WHERE ${scoped} AND id=$4`, [...owner(tx), id, status, stage, reason]);

export interface AskOutcome { notice: string; ask: SettingAskView; trialNeeded?: string }

/**
 * The owner's answer. yes: the change runs (a plugin goes to TRIAL and the same card asks for its keys);
 * no: nothing changes, and moni says what that means (定法 20: which monitors cannot be built).
 */
export async function answerAsk(tx: StoreTransaction, id: string, yes: boolean): Promise<AskOutcome> {
  const r = await lock(tx, id);
  const p = record(r.payload);
  let notice = "";
  if (!yes) {
    if (r.kind === "tool.blocked") {
      // 换个做法: the tool stays off; the task's sub-Bot is told to do without it (the next round carries this ask's answer).
      await close(tx, id, "APPROVED", "done", "换个做法");
      notice = `「${toolLabel(r.object_key)}」还关着，任务改用别的办法。`;
    } else {
      if (r.gap_id && r.kind === "plugin.install") await tx.query(`UPDATE gaps SET status='REJECTED', updated_at=now() WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND status='OPEN'`,
        [tx.scope.organizationId, tx.scope.projectId, r.gap_id]);
      await close(tx, id, "DECLINED");
      notice = r.kind === "plugin.install" ? `没装 ${(p.manifest as Manifest).name} 插件${p.gapTitle ? `，${p.gapTitle}建不了` : ""}。改主意了，在「我的设置」里装上。`
        : r.kind === "budget.raise" ? `先不改：${SETTINGS[p.key as SettingKey]?.name ?? ""}还是${p.fromText}。`
        : r.kind === "channel.add" ? "先不加：要告诉你的事只在 MonitorBot 里出现。"
        : r.kind === "plugin.disable" ? `先不停用：${p.name} 还在用。` : "没有改。";
    }
    await appendAudit(tx, { action: "setting.ask.declined", objectType: "setting_ask", objectId: id, outcome: "SUCCEEDED", details: { kind: r.kind } });
    return { notice, ask: view((await reread(tx, id))!) };
  }
  switch (r.kind) {
    case "budget.raise": case "cadence.change": {
      const out = await changeSetting(tx, { key: r.kind === "cadence.change" ? "monitor.cadence_seconds" : String(p.key), value: p.to, by: "agreed",
        words: r.source_words, ...(r.kind === "cadence.change" ? { monitor: String(p.monitor) } : {}) });
      if (out.kind === "refused") fail(409, out.reason);
      await close(tx, id, "APPROVED");
      notice = out.kind === "applied" ? `已同意，已生效：${out.what}。` : "notice" in out ? out.notice : "";
      break;
    }
    case "plugin.install": case "channel.add": case "plugin.upgrade": {
      const m = p.manifest as Manifest;
      const checked = validateManifest(m);
      if (!checked.ok) throw Object.assign(new Error(checked.reason), { statusCode: 409 });
      await writeApproved(tx, checked.manifest, "agreed");
      // 定法 20: the same card goes on: fill the keys, then one trial read. No keys needed: tried at once by the caller.
      await tx.query(`UPDATE monitor_setting_asks SET stage='key' WHERE ${scoped} AND id=$4`, [...owner(tx), id]);
      notice = checked.manifest.needs.length ? `已同意，现在是试用（TRIAL）。填上 ${checked.manifest.needs.join("、")}，先试读一次。` : "已同意，先试读一次。";
      const trialNeeded = checked.manifest.id;
      await appendAudit(tx, { action: "setting.ask.approved", objectType: "setting_ask", objectId: id, outcome: "SUCCEEDED", details: { kind: r.kind } });
      return { notice, ask: view((await reread(tx, id))!), trialNeeded };
    }
    case "channel.enable": {
      await enablePlugin(tx, r.object_key, null);
      await close(tx, id, "APPROVED");
      notice = `已重新发到 ${(p.manifest as Manifest).name}。`;
      break;
    }
    case "plugin.disable": {
      const out = await disablePlugin(tx, r.object_key, "agreed", r.source_words);
      await close(tx, id, "APPROVED");
      notice = `已${out.what}。`;
      break;
    }
    case "tool.blocked": {
      await turnOn(tx, r.object_key, "owner");
      await close(tx, id, "APPROVED", "done", "打开它");
      notice = `「${toolLabel(r.object_key)}」打开了，任务接着做。`;
      break;
    }
  }
  await appendAudit(tx, { action: "setting.ask.approved", objectType: "setting_ask", objectId: id, outcome: "SUCCEEDED", details: { kind: r.kind } });
  return { notice, ask: view((await reread(tx, id))!) };
}

async function reread(tx: StoreTransaction, id: string): Promise<AskRow | undefined> {
  return (await tx.query<AskRow>(`SELECT id, kind, object_key, categories, title, payload, source_words, stage, reason, status, gap_id, task_id, created_at, resolved_at
    FROM monitor_setting_asks WHERE ${scoped} AND id=$4`, [...owner(tx), id])).rows[0];
}

/** After the keys are saved and the trial read ran: stage done (ACTIVE) or fail with the reason (定法 20, 3a). */
export async function settleAskTrial(tx: StoreTransaction, pluginId: string, ok: boolean, reason: string): Promise<SettingAskView | null> {
  const r = (await tx.query<{ id: string; gap_id: string | null; kind: AskKind }>(`SELECT id, gap_id, kind FROM monitor_setting_asks WHERE ${scoped} AND object_key=$4
    AND kind IN ('plugin.install','plugin.upgrade','channel.add') AND status='OPEN' AND stage IN ('key','fail') ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
    [...owner(tx), pluginId])).rows[0];
  if (!r) return null;
  if (!ok) {
    await tx.query(`UPDATE monitor_setting_asks SET stage='fail', reason=$5 WHERE ${scoped} AND id=$4`, [...owner(tx), r.id, reason.slice(0, 300)]);
  } else if (r.gap_id && r.kind === "plugin.install") {
    // 定法 20 stage 3b: the owner wanted a monitor (the ask came from a missing source). The source is filled (its gap
    // closes in the same transaction), and the same ask stays open, now titled for the draft, until the draft is reviewed.
    const name = ((await getPlugin(tx, pluginId))?.name ?? pluginId).slice(0, 40);
    await tx.query(`UPDATE monitor_setting_asks SET stage='draft', reason=NULL, title=$5 WHERE ${scoped} AND id=$4`,
      [...owner(tx), r.id, `${name} 监控草稿等你审`]);
    await tx.query(`UPDATE gaps SET status='RESOLVED', updated_at=now() WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND status IN ('OPEN','RECHECKING')`,
      [tx.scope.organizationId, tx.scope.projectId, r.gap_id]);
    await settleDraftAsks(tx);
  } else {
    // 定法 20: only "装上 GitHub" was asked (no monitor): a good trial read is the end of it.
    await close(tx, r.id, "APPROVED");
  }
  return view((await reread(tx, r.id))!);
}

/**
 * 定法 20 stage 4: a stage-3b ask ends when its monitor draft has been reviewed (no version of a rule or collector on
 * the plugin's source still waits, and one was reviewed after the plugin read): approved, it is done; rejected (先不建),
 * it ends too. Either way the one thing leaves 等你决定 in the same transaction as the review. Returns how many ended.
 */
export async function settleDraftAsks(tx: StoreTransaction): Promise<number> {
  const rows = (await tx.query<{ id: string; approved: boolean }>(`SELECT a.id,
      bool_or(x.review_status='APPROVED') AS approved
    FROM monitor_setting_asks a JOIN monitor_plugins p ON p.organization_id=a.organization_id AND p.project_id=a.project_id
      AND p.user_id=a.user_id AND p.id=a.object_key
    JOIN LATERAL (
      SELECT v.review_status, v.reviewed_at FROM rules r JOIN rule_versions v ON v.organization_id=r.organization_id AND v.project_id=r.project_id
        AND v.rule_id=r.id AND v.version=r.current_version WHERE r.organization_id=a.organization_id AND r.project_id=a.project_id
        AND v.definition->>'capabilityId'=p.capability_id::text
      UNION ALL
      SELECT v.review_status, v.reviewed_at FROM collectors k JOIN collector_versions v ON v.organization_id=k.organization_id AND v.project_id=k.project_id
        AND v.collector_id=k.id AND v.version=k.current_version WHERE k.organization_id=a.organization_id AND k.project_id=a.project_id
        AND v.definition->>'capabilityId'=p.capability_id::text) x ON true
    WHERE a.organization_id=$1 AND a.project_id=$2 AND a.user_id=$3 AND a.kind='plugin.install' AND a.status='OPEN' AND a.stage='draft'
      AND p.capability_id IS NOT NULL
    GROUP BY a.id
    HAVING bool_and(x.review_status<>'PENDING') AND bool_or(x.reviewed_at >= coalesce(p.last_read_at, a.created_at))`, [...owner(tx)])).rows;
  for (const r of rows) {
    await close(tx, r.id, r.approved ? "APPROVED" : "DECLINED", "done", r.approved ? null : "草稿没通过");
    await appendAudit(tx, { action: "setting.ask.draft.reviewed", objectType: "setting_ask", objectId: r.id, outcome: "SUCCEEDED", details: { approved: r.approved } });
  }
  return rows.length;
}

/**
 * D9: ask to install a plugin (or add a channel) from its manifest. The same manifest already ACTIVE needs nothing;
 * a changed one is an upgrade (D4: changed fields change results). `gapId` ties it to a missing data source so the
 * whole way from "缺来源" to "装好" is that one thing (定法 20).
 */
export async function requestInstall(tx: StoreTransaction, raw: unknown, input: { words?: string | null; gapId?: string | null; gapTitle?: string | null }):
  Promise<{ kind: "card"; askId: string; notice: string } | { kind: "refused"; reason: string } | { kind: "unchanged"; notice: string }> {
  const checked = validateManifest(raw);
  if (!checked.ok) return { kind: "refused", reason: checked.reason };
  const m = checked.manifest;
  const have = await getPlugin(tx, m.id);
  if (have && have.manifestHash === manifestHash(m) && have.status !== "DISABLED") return { kind: "unchanged", notice: `${m.name} 已经装上了（${have.status === "ACTIVE" ? "在用" : "试用中"}）。` };
  if (have && have.manifestHash === manifestHash(m)) return { kind: "unchanged", notice: `${m.name} 停用了。重新启用要你在「我的设置」里点。` };
  if (have) {
    const cats = upgradeCategories(have.manifest, m);
    const id = await openAsk(tx, { kind: "plugin.upgrade", objectKey: m.id, categories: cats, title: `升级 ${m.name} 插件到 v${m.version}`,
      payload: { manifest: m, fromVersion: have.version, "effect:alert.criteria.change": "插件给的字段变了，用到它的监控可能判出不一样的结果。",
        "effect:access.widen": "要读的接口或钥匙变了。", "effect:notify.recipients.change": "发送的接口或钥匙变了。" }, words: input.words ?? null });
    return { kind: "card", askId: id, notice: `升级 ${m.name} 插件要你点头，卡在主会话。` };
  }
  const channel = m.kind === "channel";
  const facts = pluginFacts(m);
  const id = await openAsk(tx, { kind: channel ? "channel.add" : "plugin.install", objectKey: m.id, categories: [channel ? "notify.recipients.change" : "access.widen"],
    title: channel ? `加通知渠道：${m.name}` : `装 ${m.name} 插件${input.gapTitle ? `（缺 ${m.name} 数据来源）` : ""}`,
    payload: { manifest: m, gapTitle: input.gapTitle ?? null,
      effect: channel ? `之后要告诉你的事也发一份到${m.provides.to ?? m.name}` : facts.slice(0, 3).map(f => f[1]).join("；") }, words: input.words ?? null, gapId: input.gapId ?? null });
  return { kind: "card", askId: id, notice: channel ? `加通知渠道是改通知对象，每次都要你点头，卡在主会话。` : `缺 ${m.name} 数据来源，装上就能用。装插件要你点头，卡在主会话。` };
}

/** 定法 19, moni's side: the owner said "把 GitHub 停了". A source that monitors use waits for the card; a channel stops at once (it narrows). */
export async function requestDisable(tx: StoreTransaction, pluginId: string, words: string | null): Promise<{ notice: string; askId?: string }> {
  const p = await getPlugin(tx, pluginId) ?? fail(404, "没有这个插件。");
  if (p.status === "DISABLED") return { notice: `${p.name} 已经停用了。` };
  if (p.kind === "channel") return { notice: `已${(await disablePlugin(tx, pluginId, "moni", words)).what}。要告诉你的事只在 MonitorBot 里出现。` };
  const monitors = await pluginMonitors(tx, p);
  const askId = await openAsk(tx, { kind: "plugin.disable", objectKey: pluginId, categories: ["alert.criteria.change"], title: `停用 ${p.name} 插件`,
    payload: { name: p.name, monitors, effect: monitors.length ? `${monitors.join("、")}不再提醒你，显示「数据中断」` : "以后读不到这个来源的数据" }, words });
  return { notice: `停用 ${p.name} 会让监控不再提醒，要你点头，卡在主会话。停用只能是你的意思。`, askId };
}
