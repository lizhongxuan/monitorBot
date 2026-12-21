// D8-D10: moni's own asks that wait on the owner (等你决定). Each says in plain words what will happen, by category
// (定法 16, written from templates, never by a model, red line 18), and its buttons use this change's verb. One ask
// is one thing from start to end (定法 20, red line 17): installing a plugin moves through its stages (ask -> key ->
// fail | done) on the same row, so the 等你决定 number never jumps. Answering is the owner's own click (an owner-only
// route); no Bot can answer, and a sub-Bot cannot open one either.
import { randomUUID } from "node:crypto";
import type { StoreTransaction } from "./store/types.ts";
import { headRepository, headScope, HEAD_OBJECT, headTarget, quotesRepository } from "./github-head.ts";
import { prepareRequest } from "./request-analysis.ts";
import { appendAudit, listGaps, listMonitorRequests } from "./store/repositories.ts";
import { changeSetting, changeWatchCadence, SETTINGS, showSeconds, type SettingKey } from "./settings.ts";
import { disablePlugin, enablePlugin, fieldsReadOnSource, getPlugin, manifestHash, pluginFacts, pluginMonitors, upgradeCategories, validateManifest, writeApproved, type Manifest } from "./plugins.ts";
import { canSwitch, isOff, TOOL_LABELS, toolLabel, turnOn } from "./tool-prefs.ts";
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
    await tx.query(`UPDATE monitor_setting_asks SET payload=CASE WHEN kind='tool.blocked' THEN payload || $5::jsonb ELSE $5::jsonb END, title=$6, source_words=coalesce($7, source_words) WHERE ${scoped} AND id=$4`,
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
  let yes = verb[r.kind][0], no = r.kind === "plugin.install" && r.stage === "draft" ? "先不建" : r.kind === "plugin.install" && r.stage !== "ask" ? "先不装" : verb[r.kind][1];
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
      if (p.watch) {
        said = `从${p.fromText}改为${p.toText}检查一次，可能错过中间的提交。`;
        lines.length = 0;
        facts = facts.slice(0, 2);
      }
      yes = `同意改成${p.toText}`;
      break;
    case "plugin.install": case "plugin.upgrade": case "channel.add": case "channel.enable": {
      const m = p.manifest as Manifest;
      facts = pluginFacts(m);
      if (r.kind === "plugin.install" && headRepository(m)) {
        said = "只读取公开提交编号，无需令牌。接入后会生成草稿，监控仍需单独审核并启用。";
        break;
      }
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
      if (!r.task_id) {
        const tool = blockedTool(r);
        said = `可以用来${TOOL_LABELS[tool]?.[1] ?? toolLabel(tool)}。`;
        lines.push({head:"", text:"开启后，moni 和它派出的子 Bot 都能使用，直到你再次关闭。拒绝后工具保持关闭。"});
        yes = "允许开启";
        no = "保持关闭";
        break;
      }
      if (p.opened === true) {
        // Rereview P2-N7: opened on another task's card while this one was still stopping.
        said = `「${toolLabel(blockedTool(r))}」已经打开了。${p.task ? `「${p.task}」` : "这个任务"}停好后点「继续」，从停下的那一步接着做。`;
        facts = [["工具", `${toolLabel(blockedTool(r))}（${blockedTool(r)}）`], ["继续", "子 Bot 从停下的这一步重做"],
          ["换个做法", "把「不用这个工具」写进任务的新一版，重新安排做法"]];
        yes = "继续";
        break;
      }
      said = `${p.task ? `「${p.task}」` : "这个任务"}停在这一步：要用「${toolLabel(blockedTool(r))}」，工具已关闭。打开后，moni 和它派出的子 Bot 都能使用，相关暂停任务会继续。换个做法会保持关闭并重新安排这件事。`;
      facts = [["工具", `${toolLabel(blockedTool(r))}（${blockedTool(r)}）`], ["打开它", "重新打开这个工具，子 Bot 从停下的这一步重做。以后 moni 和它派的子 Bot 都能用"],
        ["换个做法", "工具还关着。把「不用这个工具」写进任务的新一版，重新安排做法"]];
      break;
  }
  return { id: r.id, kind: r.kind, objectKey: r.object_key, title: stageTitle(r), categories: r.categories, lines: lines.filter(l => l.text),
    ...(typeof p.turnId === "string" ? {turnId: p.turnId} : {}), said, facts, words: r.source_words, stage: r.stage, reason: r.reason, status: r.status, yes, no,
    needs: r.kind === "plugin.install" || r.kind === "channel.add" || r.kind === "plugin.upgrade" ? ((p.manifest as Manifest).needs ?? []) : [],
    manifest: p.manifest ?? null, gapId: r.gap_id, taskId: r.task_id, createdAt: r.created_at.toISOString(), resolvedAt: r.resolved_at?.toISOString() ?? null };
}

// Resolved inline requests outlive the recent review list. Select only the
// visible replies and expose no execution payload or live decision handles.
export async function pastDecisions(tx: StoreTransaction, turns: string[]) {
  if (!turns.length) return new Map<string, ReturnType<typeof view>>();
  const rows = (await tx.query<AskRow>(`SELECT DISTINCT ON (payload->>'turnId')
      id, kind, object_key, categories, title, payload, source_words, stage, reason, status, gap_id, task_id, created_at, resolved_at
    FROM monitor_setting_asks WHERE ${scoped} AND status IN ('APPROVED','DECLINED')
      AND kind IN ('cadence.change','tool.blocked') AND payload->>'turnId'=ANY($4::text[])
    ORDER BY payload->>'turnId', resolved_at DESC, id DESC`, [...owner(tx), turns])).rows;
  return new Map(rows.map(row => [String(row.payload.turnId), view(row)]));
}

export async function listAsks(tx: StoreTransaction, opts: { open?: boolean; history?: boolean } = {}): Promise<SettingAskView[]> {
  const filter = opts.open ? "status='OPEN'" : opts.history ? "status IN ('OPEN','APPROVED','DECLINED')"
    : "(status='OPEN' OR resolved_at > clock_timestamp() - interval '2 days')";
  const rows = (await tx.query<AskRow>(`SELECT id, kind, object_key, categories, title, payload, source_words, stage, reason, status, gap_id, task_id, created_at, resolved_at
      FROM monitor_setting_asks WHERE ${scoped} AND ${filter}
      ORDER BY status<>'OPEN', resolved_at DESC, created_at LIMIT 50`, [...owner(tx)])).rows;
  // Open ones first: past 50 answered asks, a new card must still be listed (it was cut off, oldest first).
  return rows.map(view);
}

async function lock(tx: StoreTransaction, id: string): Promise<AskRow> {
  const r = (await tx.query<AskRow>(`SELECT id, kind, object_key, categories, title, payload, source_words, stage, reason, status, gap_id, task_id, created_at, resolved_at
    FROM monitor_setting_asks WHERE ${scoped} AND id=$4 FOR UPDATE`, [...owner(tx), id])).rows[0] ?? fail(404, "这张卡不存在。");
  if (r.status !== "OPEN") fail(409, "这张卡已经答过了。");
  return r;
}
const close = async (tx: StoreTransaction, id: string, status: "APPROVED" | "DECLINED", stage: SettingAskView["stage"] = "done", reason: string | null = null) => {
  const card = (await tx.query<{turn: string | null; task: string | null}>(`UPDATE monitor_setting_asks
    SET status=$5, stage=$6, reason=$7, resolved_at=clock_timestamp() WHERE ${scoped} AND id=$4
    RETURNING CASE WHEN kind='tool.blocked' THEN payload->>'turnId' END AS turn, task_id AS task`,
    [...owner(tx), id, status, stage, reason])).rows[0];
  // Chat history outlives the list of recently resolved cards.
  if (card?.turn && reason) await tx.query(`UPDATE monitor_chat_turns SET answer=$5
    WHERE ${scoped} AND id=$4 AND status='READY' AND answer LIKE '已申请开启「%'`,
    [...owner(tx), card.turn, card.task ? `已选择「${reason}」。` : reason]);
};

export interface AskOutcome { notice: string; ask: SettingAskView; trialNeeded?: string }

/**
 * The owner's answer. yes: the change runs (a plugin goes to TRIAL and the same card asks for its keys);
 * no: nothing changes, and moni says what that means (定法 20: which monitors cannot be built).
 */
export async function answerAsk(tx: StoreTransaction, id: string, yes: boolean): Promise<AskOutcome> {
  // Keep the same lock order as a request or a switch change, even when two cards are answered concurrently.
  await tx.query(`SELECT 1 FROM monitor_tool_prefs WHERE ${scoped} AND tool=(
    SELECT payload->>'tool' FROM monitor_setting_asks WHERE ${scoped} AND id=$4 AND kind='tool.blocked' AND status='OPEN'
  ) FOR UPDATE`, [...owner(tx), id]);
  const r = await lock(tx, id);
  const p = record(r.payload);
  let notice = "";
  if (r.kind === "tool.blocked" && !r.task_id) {
    const tool = blockedTool(r);
    if (!canSwitch(tool) || r.object_key !== tool + ":main") fail(409, "工具权限已变化，请重新申请。");
    notice = yes ? `已允许使用「${toolLabel(tool)}」。` : `「${toolLabel(tool)}」保持关闭。`;
    await close(tx, id, yes ? "APPROVED" : "DECLINED", "done", notice);
    if (yes && !(await turnOn(tx, tool, "owner")).changeId) fail(409, "工具状态已变化，请刷新。");
    await appendAudit(tx, { action: yes ? "setting.ask.approved" : "setting.ask.declined", objectType: "setting_ask",
      objectId: id, outcome: "SUCCEEDED", details: { kind: r.kind, tool } });
    return { notice, ask: view((await reread(tx, id))!) };
  }
  if (!yes) {
    if (r.kind === "tool.blocked") {
      // 换个做法 (定法 22): the tool stays off and "不用这个工具" is written into a new revision of the task, which is
      // planned again (a running stop is finished first, as any revise does).
      const tool = blockedTool(r);
      if (r.task_id) await reviseTask(tx, r.task_id, id,
        `不要用「${toolLabel(tool)}」（${tool}）：主人把这个工具关了。换一个不用它的做法完成同样的事；做不到就在汇报里如实说明。`);
      await close(tx, id, "APPROVED", "done", "换个做法");
      notice = `「${toolLabel(tool)}」还关着。已把「不用这个工具」写进任务的新一版，重新安排做法。`;
    } else {
      // 定法 20 3a (roles review P1-4): 先不装 after the yes (keys not filled, or the trial read failed) takes the plugin
      // back out: a new one is removed, an upgrade goes back to the version that ran before.
      if ((r.stage === "key" || r.stage === "fail") && ["plugin.install", "channel.add", "plugin.upgrade"].includes(r.kind)) await withdrawTrial(tx, r.object_key);
      // 先不建 at stage 3b: the drafts on the plugin's source are this same thing, so they end with it (rejected).
      if (r.stage === "draft") {
        const cap = (await getPlugin(tx, r.object_key))?.capabilityId;
        if (cap) for (const t of ["rule", "collector"] as const) await tx.query(`UPDATE ${t}_versions v SET review_status='REJECTED', review_comment='先不建',
            reviewed_by=$4, reviewed_at=now() FROM ${t}s o WHERE o.organization_id=v.organization_id AND o.project_id=v.project_id AND o.id=v.${t}_id
            AND o.current_version=v.version AND v.organization_id=$1 AND v.project_id=$2 AND v.review_status='PENDING' AND v.definition->>'capabilityId'=$3`,
          [tx.scope.organizationId, tx.scope.projectId, cap, tx.scope.userId]);
      }
      if (r.gap_id && r.kind === "plugin.install") await tx.query(`UPDATE gaps SET status='REJECTED', version=version+1, updated_at=now() WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND status IN ('OPEN','RECHECKING')`,
        [tx.scope.organizationId, tx.scope.projectId, r.gap_id]);
      await close(tx, id, "DECLINED");
      notice = r.kind === "plugin.install" && r.stage === "draft" ? `先不建：${p.gapTitle ? `${p.gapTitle}的监控` : "监控"}没建。${(p.manifest as Manifest).name} 插件还装着，要建再跟我说。`
        : r.kind === "plugin.install" ? `没装 ${(p.manifest as Manifest).name} 插件${p.gapTitle ? `，${p.gapTitle}建不了` : ""}。改主意了，在「设置」里装上。`
        : r.kind === "budget.raise" ? `先不改：${SETTINGS[p.key as SettingKey]?.name ?? ""}还是${p.fromText}。`
        : r.kind === "channel.add" ? "先不加：要告诉你的事只在 MonitorBot 里出现。"
        : r.kind === "plugin.disable" ? `先不停用：${p.name} 还在用。` : "没有改。";
    }
    await appendAudit(tx, { action: "setting.ask.declined", objectType: "setting_ask", objectId: id, outcome: "SUCCEEDED", details: { kind: r.kind } });
    return { notice, ask: view((await reread(tx, id))!) };
  }
  switch (r.kind) {
    case "budget.raise": case "cadence.change": {
      const watch = r.kind === "cadence.change" && p.watch ? record(p.watch) : undefined;
      if (watch && await isOff(tx, "setting_change")) fail(409, "修改设置的权限已关闭，未调整间隔。");
      const out = watch ? await changeWatchCadence(tx, { id: String(watch.id), revision: String(watch.revision) },
        Number(p.to), r.source_words, { approvedCollector: String(p.monitor) }) :
        await changeSetting(tx, { key: r.kind === "cadence.change" ? "monitor.cadence_seconds" : String(p.key), value: p.to, by: "agreed",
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
      // 打开它 (定法 22): the owner's own click turns the tool on, and the stopped task goes on from the step it stopped
      // at (its sub-Bot's thread continues). Every other task stopped on the same tool and already stopped goes on too.
      const tool = blockedTool(r);
      const others = (await tx.query<AskRow>(`SELECT * FROM monitor_setting_asks WHERE ${scoped} AND kind='tool.blocked' AND status='OPEN'
        AND id<>$4 AND payload->>'tool'=$5 FOR UPDATE`, [...owner(tx), id, tool])).rows;
      if (r.task_id && !await resumeTask(tx, r.task_id, id)) fail(409, `任务还在停下，几秒后再点「${p.opened === true ? "继续" : "打开它"}」。`);
      await turnOn(tx, tool, "owner");
      await close(tx, id, "APPROVED", "done", "打开它");
      for (const o of others) {
        if (!o.task_id || await resumeTask(tx, o.task_id, o.id)) await close(tx, o.id, "APPROVED", "done", "打开它");
        // Rereview P2-N7: a task still stopping keeps its card, which now says the tool is on and waits for 继续.
        else await tx.query(`UPDATE monitor_setting_asks SET payload = payload || '{"opened":true}'::jsonb WHERE ${scoped} AND id=$4`, [...owner(tx), o.id]);
      }
      notice = `「${toolLabel(tool)}」打开了，任务从停下的那一步接着做。`;
      break;
    }
  }
  await appendAudit(tx, { action: "setting.ask.approved", objectType: "setting_ask", objectId: id, outcome: "SUCCEEDED", details: { kind: r.kind } });
  return { notice, ask: view((await reread(tx, id))!) };
}

/** 先不装 at stage 3a: a plugin still in TRIAL is taken out (never read); an upgrade goes back to its last version. */
async function withdrawTrial(tx: StoreTransaction, pluginId: string): Promise<void> {
  const p = await getPlugin(tx, pluginId);
  if (!p || p.status !== "TRIAL") return;
  if (p.previous) await tx.query(`UPDATE monitor_plugins SET manifest=previous_version, previous_version=NULL, version=(previous_version->>'version')::int,
      manifest_hash=$5, approved_hash=$5, status='ACTIVE', status_reason=NULL, updated_at=clock_timestamp() WHERE ${scoped} AND id=$4`,
    [...owner(tx), pluginId, manifestHash(p.previous)]);
  else await tx.query(`DELETE FROM monitor_plugins WHERE ${scoped} AND id=$4 AND status='TRIAL'`, [...owner(tx), pluginId]);
  await appendAudit(tx, { action: "plugin.trial.withdrawn", objectType: "plugin", objectId: pluginId, outcome: "SUCCEEDED", details: { back: p.previous ? p.previous.version : null } });
}

/** 定法 20 3b's title: the gap's monitor ("GitHub 提交监控") + 草稿等你审, or the plugin's name when no gap names it. */
function draftTitle(name: string, gapTitle: string | null): string {
  const what = gapTitle?.trim() ? gapTitle.trim() : `${name} `;
  return `${what}${what.endsWith("监控") ? "" : "监控"}草稿等你审`;
}

/** Roles review P2-11: 定法 20's title of each stage, from the server, so every place that lists the ask says the same. */
function stageTitle(r: AskRow): string {
  if (!["plugin.install", "channel.add", "plugin.upgrade"].includes(r.kind)) return r.title;
  const name = String((r.payload.manifest as Manifest | undefined)?.name ?? r.object_key);
  const cut = (s: string) => s.length > 120 ? s.slice(0, 119) + "…" : s;
  if (r.stage === "ask" && r.kind === "plugin.install" && r.gap_id) return cut(`缺 ${name} 数据来源`);
  if (r.stage === "key") return cut(`等你填 ${name} 钥匙`);
  if (r.stage === "fail") return cut(`${name} 试读失败：${r.reason ?? "没读到数据"}`);
  // Rereview P2-N2 (定法 20 3b): "GitHub 提交监控草稿等你审", named for the monitor the owner asked for.
  if (r.stage === "draft") return cut(draftTitle(name, typeof r.payload.gapTitle === "string" ? r.payload.gapTitle : null));
  return r.title;
}

/** The tool a tool.blocked ask is about (object_key is tool:task since roles review P2-4). */
const blockedTool = (r: Pick<AskRow, "object_key" | "payload">) => typeof r.payload.tool === "string" ? r.payload.tool : r.object_key.split(":")[0]!;

/** 打开它: a stopped task goes on. False while its stop is still on its way (PAUSING). */
async function resumeTask(tx: StoreTransaction, taskId: string, askId: string): Promise<boolean> {
  const t = (await tx.query<{ revision: number; status: string }>(`SELECT revision, status FROM monitor_tasks WHERE ${scoped} AND id=$4`, [...owner(tx), taskId])).rows[0];
  if (!t || t.status !== "PAUSED") return t?.status !== "PAUSING";
  const { commandTask } = await import("./tasks.ts");
  await commandTask(tx, taskId, { requestId: `tool-open:${askId}`, kind: "resume", expectedRevision: t.revision });
  return true;
}

/** 换个做法: the change goes into a new revision of the task (planned again). */
async function reviseTask(tx: StoreTransaction, taskId: string, askId: string, message: string): Promise<void> {
  const t = (await tx.query<{ revision: number; status: string }>(`SELECT revision, status FROM monitor_tasks WHERE ${scoped} AND id=$4`, [...owner(tx), taskId])).rows[0];
  if (!t || ["DONE", "FAILED", "CANCELLED"].includes(t.status)) return;
  const { commandTask } = await import("./tasks.ts");
  const { command } = await commandTask(tx, taskId, { requestId: `tool-other:${askId}`, kind: "revise", expectedRevision: t.revision, message });
  // P0-01 (E-handover 4.3): the change is the server's template for the card the owner pressed, not the owner's words:
  // context only, so the owner's earlier words still back a proxy answer (without it the revision is unattributed).
  const { recordSources } = await import("./provenance.ts");
  await recordSources(tx, taskId, command.expectedRevision + 1, [{ kind: "card_answer", id: askId, speaker: "unknown", role: "context", body: message }]);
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
    const plugin = await getPlugin(tx, pluginId);
    const name = (plugin?.name ?? pluginId).slice(0, 40);
    const repository = plugin && headRepository(plugin.manifest);
    if (repository) {
      // Bind only the exact, approved, member-owned request. A file produced
      // by an assistant cannot bind a source or pass this verification.
      const gap = (await listGaps(tx, { id: r.gap_id }))[0];
      const ids = gap?.requestIds;
      const requests = Array.isArray(ids) ? await listMonitorRequests(tx, { ids }) : [];
      if (!gap || !Array.isArray(ids) || !requests.length || requests.length !== ids.length ||
          requests.some(req => req.createdBy !== tx.scope.userId || req.source !== "chat"
            || gap.gapKey !== "request-capability:" + req.groupKey || !quotesRepository(String(req.description), repository)
            || (Object.keys(record(req.scope)).length ? headTarget(req.objectType,record(req.scope))!==repository
              || record(req.scope).plugin!==pluginId : !!plugin.manifest.provides.branch)))
        fail(409, "关联的需求或范围已变化，请重新核对。");
      // Older chat requests recorded only the owner's free text and empty scope.
      for (const req of requests) if (!headTarget(req.objectType, record(req.scope))) {
        const updated = await tx.query(`UPDATE monitor_requests SET object_type=$5,scope=$6,version=version+1,updated_at=now()
          WHERE organization_id=$1 AND project_id=$2 AND submitted_by=$3 AND id=$4 AND version=$7 AND scope='{}'::jsonb`,
          [...owner(tx), req.id, HEAD_OBJECT, headScope(repository), req.version]);
        if (!updated.rowCount) fail(409, "需求已更新，请重新核对。");
      }
      const prepared = await prepareRequest(tx, String(requests[0]!.id));
      if (prepared.status !== "READY" || !prepared.rule || !prepared.collector) fail(409, "尚未准备好监控草稿。");
    }
    const gapTitle = (await reread(tx, r.id))?.payload.gapTitle;
    await tx.query(`UPDATE monitor_setting_asks SET stage='draft', reason=NULL, title=$5 WHERE ${scoped} AND id=$4`,
      [...owner(tx), r.id, draftTitle(name, typeof gapTitle === "string" ? gapTitle : null).slice(0, 120)]);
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
      bool_and(x.review_status='APPROVED') AS approved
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
  if (have && have.manifestHash === manifestHash(m)) return { kind: "unchanged", notice: `${m.name} 停用了。重新启用要你在「设置」里点。` };
  if (have) {
    // D4 replay (roles review P2-5): a change of the field list alone keeps every monitor's result when each field a rule
    // on this source reads is still provided (the records, ids and objects stay as they were): no alert.criteria.change.
    // The card itself stays (an upgrade is always the owner's, D9 acceptance).
    let cats = upgradeCategories(have.manifest, m);
    const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    if (cats.includes("alert.criteria.change") && same(have.manifest.provides.objects, m.provides.objects) && have.manifest.provides.records === m.provides.records
      && have.manifest.provides.idField === m.provides.idField) {
      const read = await fieldsReadOnSource(tx, have.capabilityId);
      if (read.every(f => (m.provides.fields ?? []).includes(f))) cats = cats.filter(c => c !== "alert.criteria.change");
      if (!cats.length) cats = ["access.widen"];
    }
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
  const impact = monitors.length ? `依赖它的 ${monitors.length} 项监控将无法继续提醒` : "目前没有监控依赖它";
  return { notice: `「${p.name}」仍在使用。${impact}，请在确认卡上决定是否停用。`, askId };
}
