import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, realpath, mkdir, rm, writeFile, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { MonitorDatabase, applyMigrations } from "./store/index.ts";
import { seedLocalFixture } from "./seed.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { acceptTask, ensureMainSession } from "./tasks.ts";
import { acceptedDir } from "./managed-bots/acceptance.ts";
import { changeLabel, findFiles, listFiles, readSelection, storeAttachment, versionContent } from "./conversation-files.ts";
import { checkedPaths, deliveryFile, fileMessage, readDelivery } from "./task-files.ts";
import { selectionForTask } from "./managed-bots/selection-input.ts";
import { verify } from "./managed-bots/acceptance.ts";
import { chooseResult } from "./local-reminders.ts";

const connectionString = process.env.MONITOR_TEST_DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(connectionString))("conversation files", () => {
  const schema = "files_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
  const db = new MonitorDatabase(pool);
  const scope = {
    organizationId: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000101",
    userId: "fixture-admin",
  };
  const another = { ...scope, userId: "fixture-super-admin" };
  let root: string;
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "files-test-")));
    vi.stubEnv("MONITOR_SANDBOX_DIR", join(root, "test-sandbox"));
    await pool.query("create schema " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool.query("drop schema if exists " + schema + " cascade");
    await db.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("paginates same-name imports, preserves exact bytes and rejects stale or cross-member writes", async () => {
    const attachment = { name: "report.csv", mime: "text/csv", data: Buffer.from("编号\r\n0001\r\n").toString("base64") };
    const key = randomUUID();
    const id = await db.transaction(scope, async (tx) => {
      const original = await storeAttachment(tx, null, key, attachment);
      expect(await storeAttachment(tx, null, key, attachment)).toBe(original);
      for (let i = 1; i <= 21; i++) await storeAttachment(tx, null, randomUUID(), attachment);
      const first = await listFiles(tx, { source: "mine" });
      expect(first.items).toHaveLength(20);
      const last = await listFiles(tx, { before: first.next!, source: "mine" });
      expect(last.items).toHaveLength(2);
      expect(new Set([...first.items, ...last.items].map((f) => f.groupId)).size).toBe(22);
      return "a-" + original;
    });
    const request = randomUUID();
    await db.transaction(scope, async (tx) => {
      const renamed = await changeLabel(tx, id, undefined, { alias: "清单" }, 0, request);
      expect(await changeLabel(tx, id, undefined, { alias: "清单" }, 0, request)).toEqual(renamed);
      expect((await listFiles(tx, { q: "清单.csv" })).items[0]?.name).toBe("report.csv");
      const starred = await changeLabel(tx, id, undefined, { starred: true }, 1, randomUUID());
      await changeLabel(tx, id, undefined, { archived: true }, starred.revision, randomUUID());
      expect((await listFiles(tx, { view: "starred" })).items).toHaveLength(0);
      expect((await listFiles(tx, { view: "archived" })).items[0]?.starred).toBe(true);
      expect((await versionContent(tx, root, id)).bytes.toString("base64")).toBe(attachment.data);
    });
    await expect(
      db.transaction(scope, (tx) => changeLabel(tx, id, undefined, { alias: "旧" }, 1, randomUUID()))
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(db.transaction(another, (tx) => versionContent(tx, root, id))).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      db.transaction(another, (tx) => changeLabel(tx, id, undefined, { alias: "另一个人" }, 0, randomUUID()))
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      db.transaction(scope, (tx) => storeAttachment(tx, null, key, { ...attachment, data: "eHl6" }))
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("delivers a file judged by row_selection alone through the transcript and file browser, once", async () => {
    const chat = await db.transaction(scope, ensureMainSession);
    const message = "按客户分组，按时间取最新，时间相同取序号大，缺失单行核对。输出行标到 result.json。\n客户|行标|序号|时间\n甲|A|1|缺";
    const check = selectionForTask(message);
    if (!check || !("rows" in check)) throw new Error("missing row check");
    const { task } = await db.transaction(scope, tx => acceptTask(tx, { requestId: randomUUID(), message, sessionId: chat }, null));
    const workspace = join(root, task.id);
    const body = JSON.stringify({ keep: [], review: ["A"], ask: false });
    await mkdir(workspace);
    await writeFile(join(workspace, check.path), body);
    const verdict = await verify(workspace, [check], 0);
    expect(verdict.verdict).toBe("PASSED");
    expect(fileMessage(task.title, [check])?.files).toEqual([check.path]);
    expect(checkedPaths([check, { kind: "json_field", path: check.path }])).toEqual([check.path]);
    const resultId = await db.transaction(scope, async tx => {
      const keys = [scope.organizationId, scope.projectId, scope.userId, task.id];
      await tx.query(`INSERT INTO monitor_task_acceptance_criteria(organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
        VALUES($1,$2,$3,$4,1,$5::jsonb,1,$6)`, [...keys, JSON.stringify([check]), workspace]);
      await tx.query(`INSERT INTO monitor_task_acceptance_results(organization_id,project_id,user_id,task_id,id,task_revision,attempt,verdict,checks)
        VALUES($1,$2,$3,$4,$5,1,1,'PASSED',$6)`, [...keys, randomUUID(), JSON.stringify(verdict.checks)]);
      await tx.query("UPDATE monitor_tasks SET status='DONE',acceptance='PASSED',attempt=1 WHERE id=$1", [task.id]);
      const id = (await tx.query<{ result_id: string }>(`UPDATE monitor_task_revisions SET result_id=coalesce(result_id,gen_random_uuid()),
        result_chat_id=$2,result_status='DONE',result_attempt=1,result_at=clock_timestamp() WHERE task_id=$1 RETURNING result_id`, [task.id, chat])).rows[0]!.result_id;
      const file = await deliveryFile(tx, id, 0, chat);
      expect((await readDelivery(root, file!))?.bytes.toString()).toBe(body);
      expect(await deliveryFile(tx, id, 1, chat)).toBeUndefined();
      expect((await readSelection(tx, root, { task: task.id, path: check.path, version: 1, chat })).bytes.toString()).toBe(body);
      return id;
    });
    expect(await db.transaction(another, tx => deliveryFile(tx, resultId, 0))).toBeUndefined();
  });

  it("keeps the judged copy until an explicit choice, invalidates stale ids and rejects symlinks", async () => {
    const chat = await db.transaction(scope, ensureMainSession);
    const { task } = await db.transaction(scope, (tx) =>
      acceptTask(tx, { requestId: randomUUID(), title: "生成说明", message: "写一个说明文件", sessionId: chat }, null)
    );
    const workspace = join(root, task.id),
      kept = acceptedDir(task.id, 1, 1);
    const path = "out.txt",
      current = join(workspace, path);
    await mkdir(workspace);
    await mkdir(kept, { recursive: true });
    await writeFile(current, "current");
    await writeFile(join(kept, path), "verified");
    const sha256 = createHash("sha256").update("verified").digest("hex");
    const pick = { task: task.id, path, version: 1, chat };
    const stale = await db.transaction(scope, async (tx) => {
      const keys = [scope.organizationId, scope.projectId, scope.userId, task.id];
      await tx.query(
        `INSERT INTO monitor_task_acceptance_criteria(organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
        VALUES($1,$2,$3,$4,1,$5::jsonb,1,$6)`,
        [...keys, JSON.stringify([{ kind: "file_exists", path }]), workspace]
      );
      await tx.query(
        `INSERT INTO monitor_task_acceptance_results(organization_id,project_id,user_id,task_id,id,task_revision,attempt,verdict,checks)
        VALUES($1,$2,$3,$4,$5,1,1,'PASSED',$6)`,
        [...keys, randomUUID(), JSON.stringify([{ name: "存在", ok: true, path, sha256 }])]
      );
      await tx.query("UPDATE monitor_tasks SET status='DONE',acceptance='PASSED',attempt=1 WHERE id=$1", [task.id]);
      await tx.query(
        `INSERT INTO monitor_delivery_snapshots(organization_id,project_id,user_id,task_id,revision,attempt,told,files,changed,kept)
        VALUES($1,$2,$3,$4,1,1,'task',$5,true,$6)`,
        [...keys, JSON.stringify([{ path, accepted: sha256, delivered: null }]), kept]
      );
      const before = await readSelection(tx, root, pick);
      expect(before.state).toBe("decide");
      expect(before.bytes.toString()).toBe("verified");
      const old = (await findFiles(tx, pick)).selected.id;
      await chooseResult(tx, task.id, 1, "current");
      expect((await readSelection(tx, root, pick)).bytes.toString()).toBe("current");
      return old;
    });
    await expect(db.transaction(scope, (tx) => versionContent(tx, root, stale))).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      db.transaction(scope, (tx) => readSelection(tx, root, { ...pick, path: "../out.txt" }))
    ).rejects.toMatchObject({ statusCode: 404 });
    await unlink(current);
    await symlink(join(kept, path), current);
    await expect(db.transaction(scope, (tx) => readSelection(tx, root, pick))).rejects.toMatchObject({ statusCode: 404 });
  });
});
