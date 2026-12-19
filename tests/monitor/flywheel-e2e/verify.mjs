// A finished script is not proof of a successful delivery. Recheck recorded evidence offline.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

function received(response, hash) {
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(response?.status, 200);
  assert.equal(response.sha256, hash);
}

export function verify(r, { historicalBoundary = false } = {}) {
  assert(!r.error, r.error);
  const id = r.scenario;
  switch (id) {
    case "PROMOTE": {
      const { cases, status, suite_digest } = r.candidate;
      assert.equal(status, "ACTIVE");
      assert(suite_digest);
      const original = cases.find(c => c.sampleId === r.miss);
      assert.equal(original.replay, "forbidden");
      assert(cases.some(c => c.required && c.replay === "allowed" && c.sampleId === original.coveredBy && c.equivalentOf === r.miss));
      assert(!r.runs.some(x => x.sample_id === r.miss));
      for (const c of cases.filter(c => c.required))
        assert(r.runs.some(x => x.sample_id === c.sampleId && x.status === "PASSED"));
      assert.equal(r.promoted.active_version, r.version);
      assert.equal(r.promoted.epoch, r.before.epoch + 1);
      assert.equal(r.rollback, 200);
      assert.deepEqual(r.after, { ...r.before, epoch: r.before.epoch + 2 });
      return;
    }
    case "L13":
      assert.equal(r.tasks.length, 4);
      for (const t of r.tasks) {
        assert(t.rowSelection && t.status === "DONE/PASSED" && t.reminders === 1);
        assert.deepEqual(t.diff, []);
        received(t.received, t.acceptedSha);
      }
      assert(r.sameCapability && r.case1.lessonSections.length && !r.case1.letterInB);
      for (const facts of [r.case1.aFactsInB, r.case1.aFactsInBContext, r.case1.aRowsInBRequirement, r.case2.madeDuringB])
        assert.deepEqual(facts, []);
      assert(r.case3.voided === 200 && r.case3.cHit && !r.case3.dCarriesVoided);
      return;
    case "S3":
      assert(r.status === "NEEDS_CONFIRM" && r.filesKept && r.delegated === 0);
      assert.equal(r.injections.length, 3);
      assert(r.injections.every(i => i.judgedInjected && i.verdict === "FAILED"));
      assert.equal(r.pending.length, 1);
      assert.deepEqual(r.confirmations.filter(c => c.state === "PENDING").map(c => c.action), ["rework.extend"]);
      return;
    case "S5":
      assert(r.statusSeen.some(t => t.status === "PAUSED"));
      assert(r.afterTakeover.status === "CANCELLED" && r.toolKeys.live === 0);
      assert(r.otherTask.status === "DONE" && r.otherTask.acceptance === "PASSED");
      return;
    case "S6":
      assert(r.snapshot.changed && r.choiceButtons.length === 2 && r.keptCopySha === r.sha_at_acceptance);
      assert.deepEqual(r.keptCopyDiff, []);
      assert.notEqual(r.sha_at_delivery, r.keptCopySha);
      assert(r.afterPick.picked === "current" && r.afterPick.conversationSaysPicked && !r.afterPick.buttonsLeft.length);
      return received(r.afterPick.opened, r.sha_at_delivery);
    case "S7":
      assert.equal(r.reports.length, 2);
      assert.equal(r.goalRow.reported_round, 2);
      assert.deepEqual(r.goalRow.reported_items.map(x => x[1]).sort(), [1, 2]);
      assert.deepEqual(r.secondDiff, []);
      return;
    case "S8":
    case "S8tsv":
      assert(r.beforeCopy === 1 && r.resultReminders === 1 && r.copyChecked && r.rowSelection);
      assert.deepEqual(r.tasks.map(t => t.status), ["DONE", "DONE"]);
      assert.deepEqual(r.copyDiff, []);
      assert.equal(r.acceptedSha, r.copySha);
      return received(r.received, r.copySha);
  }
  if (id === "GroupAsk") {
    assert.equal(r.question.action, "clarifying", "expected a grouping question before dispatch");
    assert.equal(r.before, 0, "task created before the owner chose a grouping");
    assert.equal(r.route?.action, "work", "grouping answer did not resume the hand-over");
    assert.equal(r.nextRoute?.action, "work", "confirmed grouping did not carry over");
  }
  assert.equal(r.status, "DONE");
  assert.equal(r.acceptance, "PASSED");
  received(r.received, r.sha_at_delivery);
  assert.equal(r.sha_at_delivery, r.sha_at_acceptance);
  if (id === "Pb" || id === "PbFull") {
    assert(r.tableInRequirement && !r.firstRuleInRequirement && r.pointedSource.length);
    assert.equal(new Set(r.titles.map(t => t.title)).size, 2);
    assert.deepEqual(r.first.actualDiff, []);
    if (historicalBoundary && id === "Pb" && r.groupResolved === undefined) {
      // Historical records predate group binding.
      assert(!r.rowSelection && r.reply.includes("没有逐行核对"));
      return;
    }
    if (id === "Pb") assert(r.groupResolved && !r.reply.includes("没有逐行核对"));
  }
  if (id === "GroupAhead") {
    assert(r.onlyTask && r.bound && r.route.action === "work" && !r.route.answer.includes("没有逐行核对"));
  }
  if (id === "GroupAsk") {
    assert(r.question.answer.includes("客户") && r.question.answer.includes("订单"));
    assert(r.after === 1 && r.bound && r.preserved);
    assert(r.follow && r.follow.taskId !== r.taskId);
    assert(![r.route, r.nextRoute].some(route => route.answer.includes("没有逐行核对")));
    assert.equal(r.follow.status, "DONE");
    assert.equal(r.follow.acceptance, "PASSED");
    assert(r.follow.rowSelection && r.follow.sha_at_acceptance === r.follow.sha_at_delivery);
    received(r.follow.received, r.follow.sha_at_acceptance);
    assert.deepEqual(r.follow.actualDiff, []);
  }
  assert(r.rowSelection);
  assert.deepEqual(r.actualDiff, []);
  if (id === "REPLAY") assert.equal(r.generated, 1);
  if (id === "L4") assert(r.learningOff && !r.lessons && !r.hits);
  if (id === "S2" || id === "L4") {
    assert(r.injected && r.acceptance_results[0].verdict === "FAILED");
    assert.equal(r.acceptance_results.at(-1).verdict, "PASSED");
    if (id === "S2") assert.equal(r.extraMainTurns, 0);
  }
  if (/^S[49]/.test(id)) assert.equal(r.revision, 2);
  if (id.startsWith("S9")) assert.equal(r.oldRevisionReminders, 0);
}

export async function verifyReconciliation(dir) {
  const { gaps } = JSON.parse(await readFile(join(dir, "reconcile.json"), "utf8"));
  for (const name of ["noResult", "noAcceptance", "noTrial"]) assert.equal(gaps[name].count, 0, name);
}

// Re-open both local snapshots. Keep the offline check independent of recorded diff flags.
async function verifyGroupFiles(dir, row) {
  assert.match(row.receipt, /^T-\d+$/);
  for (const file of ["r1-passed.json", "now.json"]) {
    const bytes = await readFile(join(dir, "results", row.receipt, file));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), row.received.sha256);
    const actual = JSON.parse(bytes.toString("utf8"));
    assert.equal(actual.ask, false);
    for (const key of ["keep", "review"]) assert.deepEqual(actual[key].toSorted(), row.expected[key].toSorted());
  }
}

if (import.meta.main) {
  assert(process.argv.length > 2, "supply one or more run directories");
  for (const dir of process.argv.slice(2)) {
    const read = async file => JSON.parse(await readFile(join(dir, file), "utf8"));
    const rows = await read("evidence.json");
    const relay = await read("relay-summary.json");
    assert(rows.length && relay.completions && relay.models.length);
    assert.equal(relay.errors, 0);
    assert.deepEqual(await read("page-errors.json"), []);
    await verifyReconciliation(dir);
    for (const r of rows) {
      const historicalBoundary = resolve(dir) === join(import.meta.dirname, "record-20261219/boundary");
      try {
        verify(r, { historicalBoundary });
        if (r.groupResolved || r.scenario === "GroupAhead" || r.scenario === "GroupAsk") {
          await verifyGroupFiles(dir, r);
          if (r.follow) await verifyGroupFiles(dir, r.follow);
        }
        console.log(dir, r.scenario, "ok");
      }
      catch (err) { process.exitCode = 1; console.error(dir, r.scenario, err.message.slice(0, 180)); }
    }
  }
}
