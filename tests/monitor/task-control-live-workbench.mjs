// PA-03 / P0-1 against a running MonitorBot in personal mode with its real
// task routes (nothing mocked in the browser) and its real executor behind it.
// The page opened with the start-up link answers a server-side confirmation
// card; a page opened without it, and a script without the browser cookie,
// cannot. Then one running task is paused and resumed from the rail.
//
//   MONITOR_LIVE_URL=http://127.0.0.1:4184 MONITOR_LIVE_LAUNCH=<token from the start-up link> \
//     node tests/monitor/task-control-live-workbench.mjs
// Optional: MONITOR_LIVE_PAUSE=<task id of a RUNNING task> to also pause and resume it.
import { reviewTab, reviewDetails } from "./chat-navigation.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const url = process.env.MONITOR_LIVE_URL;
const launch = process.env.MONITOR_LIVE_LAUNCH;
assert(url && /^http:\/\/127\.0\.0\.1:\d+$/.test(url) && launch, "Set MONITOR_LIVE_URL (loopback) and MONITOR_LIVE_LAUNCH.");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome", headless: true });
try {
  // In-page fetch: the browser adds sec-fetch-site and the cookies itself, exactly like the workbench does.
  const call = (page, path, body) => page.evaluate(async ([path, body]) => {
    const s = await (await fetch("/api/monitor/session")).json();
    const r = await fetch("/api/monitor/" + path, body === undefined ? {} : { method: "POST",
      headers: { "Content-Type": "application/json", "x-csrf-token": s.csrfToken }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null), confirmReady: s.confirmReady };
  }, [path, body]);

  const owner = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errors = [];
  owner.on("pageerror", e => errors.push(e.message));
  owner.setDefaultTimeout(15000);
  await owner.goto(url + "/?launch=" + encodeURIComponent(launch) + "#chat/main");
  await owner.getByLabel(/给 .+ 发消息/).waitFor();
  assert.doesNotMatch(owner.url(), /launch=/, "the launch token is removed from the address bar");
  assert.equal((await call(owner, "tasks")).confirmReady, true);

  // A fresh live server has no task yet: hand one over the way 「另开子会话」 does (a real task on the real executor).
  const handOver = async message => {
    const r = await call(owner, "tasks", { requestId: "live-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), message });
    assert.equal(r.status < 300, true, JSON.stringify(r.body));
    return r.body.task;
  };
  let tasks = (await call(owner, "tasks")).body.items;
  if (!tasks.length) { await handOver("把下载文件夹里的旧安装包列出来"); tasks = (await call(owner, "tasks")).body.items; }
  const target = tasks.find(t => t.status === "DONE") ?? tasks[0];
  assert(target, "needs at least one task on the live server");
  // A card left open by an earlier run is declined first, so this run's card is the one on screen.
  for (let left = target.confirmation, i = 0; left && i < 10; i++) {
    const r = await call(owner, "tasks/" + target.id + "/confirmations/" + left.id, { behavior: "deny" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    left = r.body.confirmation;
  }
  const folder = "/tmp/moni-live-e2e-" + Date.now().toString(36);
  // A real server-side request: widen this task to one outside folder (scope.expand, always per-use).
  const asked = await call(owner, "grants", { taskId: target.id, kind: "path", scope: { path: folder, access: "read" }, expiresInMs: 60000 });
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  // Every task here has ended, so the page is not polling: open it again to pick the request up.
  await owner.reload();
  await (await reviewTab(owner)).click();
  const card = owner.locator('.task-confirm[data-confirm="' + target.id + '"]');
  await card.waitFor({ timeout: 20000 });
  // Design round 11: what exactly is widened is under 看原话.
  const details = await reviewDetails(owner, card);
  assert.match(await details.innerText(), new RegExp("只读 \\S*" + folder + "，1 分钟"));

  await owner.keyboard.press("Escape");
  // A second browser profile opened WITHOUT the start-up link: same UI, the answer is refused.
  const stranger = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  stranger.setDefaultTimeout(15000);
  await stranger.goto(url + "/#chat/main");
  // Retest P1-D: without the start-up link the page reads nothing at all, and says how to open it.
  await stranger.getByText(/还没确认是本机浏览器/).waitFor();
  const strangerRead = await call(stranger, "tasks");
  assert.equal(strangerRead.confirmReady, false);
  assert.equal(strangerRead.status, 403);
  assert.equal(strangerRead.body.error.code, "LOCAL_CONFIRM_REQUIRED");
  // A script with no browser headers at all cannot even read the CSRF token.
  assert.equal((await fetch(url + "/api/monitor/session")).status, 403);

  // The owner's page answers it; the grant now exists for that task.
  await card.getByRole("button", { name: "同意本次" }).click();
  await card.waitFor({ state: "detached", timeout: 20000 });
  const grants = (await call(owner, "grants?taskId=" + target.id)).body.items;
  assert(grants.some(g => g.scope.path.endsWith(folder) && g.state !== "revoked"), JSON.stringify(grants));

  // MONITOR_LIVE_PAUSE=new hands over a new task for this (it stays queued while the main Bot plans).
  const pause = process.env.MONITOR_LIVE_PAUSE === "new" ? (await handOver("整理本周周报素材，列成三条")).id : process.env.MONITOR_LIVE_PAUSE;
  if (pause) {
    const t = (await call(owner, "tasks/" + pause)).body;
    // Design round 11: pause and resume are on the 任务 page's detail dock.
    const rail = owner.locator(".task-card");
    await owner.goto(url + "/#tasks/t/" + t.id);
    // The page shows that very task before its controls are used (a task not listed yet is never swapped for another).
    await owner.locator(".task-reader h1").getByText(t.title, { exact: true }).waitFor({ timeout: 20000 });
    await rail.getByRole("button", { name: "暂停这件", exact: true }).click();
    await rail.getByRole("button", { name: "继续这件", exact: true }).waitFor({ timeout: 60000 });
    await rail.getByRole("button", { name: "继续这件", exact: true }).click();
    await rail.getByRole("button", { name: "暂停这件", exact: true }).waitFor({ timeout: 60000 });
  }
  assert.deepEqual(errors, []);
  console.log("PASS: live task routes, launch-link page confirms a scope.expand card, unlinked page and script refused" + (pause ? ", pause and resume" : ""));
} finally {
  await browser.close();
}
