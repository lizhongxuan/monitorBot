// Exercise an actual copy from the disk image, without the repo's services, profiles or provider keys.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const root = resolve(import.meta.dirname, "../..");
const read = path => readFileSync(path, "utf8");
const { version } = JSON.parse(read(join(root, "package.json")));
const dmg = join(root, "release", `MonitorBot-${version}-arm64.dmg`);
const tmp = mkdtempSync(join(tmpdir(), "MonitorBot 本地测试 "));
const mount = join(tmp, "volume");
const app = join(tmp, "MonitorBot.app");
const bin = join(app, "Contents/MacOS");
const cwd = join(app, "Contents/Resources/app");
const home = join(tmp, "Library/Application Support/MonitorBot/desktop");
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: "inherit", timeout: 150000 });
const env = { HOME: tmp, TMPDIR: tmp, PATH: bin + ":/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8", NODE_ENV: "production" };
const launch = () => spawn(join(bin, "node"), ["runtime.mjs"], { cwd, env, stdio: ["pipe", "pipe", "inherit"] });

async function check(restarting) {
  const process = launch();
  const exit = once(process, "exit");
  const timeout = setTimeout(() => process.stdin.end(), 95000);
  const config = join(home, "local.json");
  let origin;
  try {
    for await (const line of createInterface({ input: process.stdout })) {
      if (!line.startsWith("{")) continue;
      const url = new URL(JSON.parse(line).link);
      origin = url.origin;
      const local = JSON.parse(read(config));
      assert.equal(origin, "http://127.0.0.1:" + local.web);
      assert.equal(statSync(config).mode & 0o077, 0);
      const upgrade = JSON.parse(read(join(home, "upgrade.json")));
      assert.equal(upgrade.status, "done");
      assert.equal(upgrade.applied.length === 0, restarting);
      const headers = { "sec-fetch-site": "same-origin", origin };
      const get = path => fetch(origin + "/api/monitor/" + path, { headers });
      assert.equal((await get("chats/bots")).status, 403);
      const session = await (await get("session")).json();
      assert.equal(session.confirmReady, false);
      const claim = () => fetch(origin + "/api/monitor/session/claim", { method: "POST",
        headers: { ...headers, "x-csrf-token": session.csrfToken, "content-type": "application/json" },
        body: JSON.stringify({ token: url.searchParams.get("launch") }) });
      const result = await claim();
      assert.equal(result.status, 200);
      assert.equal((await claim()).status, 403);
      headers.cookie = result.headers.get("set-cookie").split(";")[0];
      assert.equal((await (await get("session")).json()).confirmReady, true);
      const bots = await (await get("chats/bots")).json();
      assert.equal(bots.settings, `http://127.0.0.1:${local.bot}/?connect=ai`);
      assert.match(await (await fetch(bots.settings)).text(), /<!doctype html/i);
      const status = await (await get("chats/assistant-status")).json();
      assert.equal(status.service, "online");
      assert.equal(status.mainBot, false);
      const port = Number(read(join(home, "database/postmaster.pid")).split("\n")[3]);
      const { Client } = createRequire(join(cwd, "runtime.mjs"))("pg");
      const db = new Client({ port, host: "127.0.0.1", database: "postgres", user: "monitor_app", password: local.app });
      await db.connect();
      try {
        const role = await db.query("SELECT rolsuper OR rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user");
        assert.equal(role.rows[0].bypass, false);
      } finally { await db.end(); }
      // Check actual rows with an owner connection so RLS cannot hide a stray task or notification.
      const owner = new Client({ port, host: "127.0.0.1", database: "postgres", user: "monitor_owner", password: local.owner });
      await owner.connect();
      try {
        for (const table of ["monitor_chat_turns", "monitor_tasks", "monitor_task_attempt_steps", "notifications", "operations"]) {
          assert.equal((await owner.query("SELECT count(*)::int AS n FROM " + table)).rows[0].n, 0, table);
        }
      } finally { await owner.end(); }
      const second = launch();
      try { assert.equal((await once(second, "exit", { signal: AbortSignal.timeout(10000) }))[0], 2); }
      finally { second.stdin.end(); }
      assert.equal((await get("chats/bots")).status, 200);
      break;
    }
    assert.ok(origin, "应用未返回启动链接");
  } finally {
    clearTimeout(timeout);
    process.stdin.end();
    const [code] = await exit;
    assert.equal(code, 0);
  }
  for (const file of ["database/postmaster.pid", "launcher.lock", "runtime.lock"])
    assert.ok(!existsSync(join(home, file)), file + " 未清理");
  const local = JSON.parse(read(config));
  for (const port of [local.web, local.bot]) {
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) }));
  }
  return read(config);
}

try {
  run("hdiutil", "verify", "-quiet", dmg);
  run("hdiutil", "attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, dmg);
  try {
    assert.equal(readlinkSync(join(mount, "Applications")), "/Applications");
    run("ditto", join(mount, "MonitorBot.app"), app);
  } finally { run("hdiutil", "detach", mount); }
  run("codesign", "--verify", "--deep", "--strict", app);
  run(join(bin, "MonitorBot"), "--verify-installation");
  const saved = await check(false);
  const occupied = createServer(socket => socket.destroy()).listen(JSON.parse(saved).bot, "127.0.0.1");
  await once(occupied, "listening");
  const conflict = launch();
  try {
    assert.equal((await once(conflict, "exit", { signal: AbortSignal.timeout(10000) }))[0], 3);
    assert.ok(!existsSync(join(home, "database/postmaster.pid")));
  } finally { conflict.stdin.end(); occupied.close(); }
  // Simulate an earlier migration list only in this disposable profile.
  const schema = read(join(home, "schema"));
  writeFileSync(join(home, "schema"), schema.split("\n").slice(0, -1).join("\n"));
  const reopened = await check(true);
  assert.ok(saved === reopened, "重启后改变了本机身份");
  assert.equal(read(join(home, "schema")), schema);
  const backups = readdirSync(home).filter(n => n.startsWith("backup-"));
  assert.equal(backups.length, 1);
  assert.equal(read(join(home, backups[0], "database/PG_VERSION")).trim(), "18");
  console.log("通过：DMG 安装副本、原生窗口、主会话、设置、独立数据库、会话验证、重复启动、端口冲突、升级备份、退出和重启。");
} finally {
  if (!existsSync(mount)) rmSync(tmp, { recursive: true, force: true });
}
