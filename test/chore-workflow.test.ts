import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { choreTitle } from "../src/chores.ts";
import { choreWorkDir, createCheckpointSaver, createChoreMachine, mergeDecision, stepPosition, type ChoreInput, type MergeFacts } from "../src/chore-workflow.ts";
import type { ReviewVerdict } from "../src/agents.ts";
import { fakeWorld, reviewerModel, reviewerSetup, type FakeOptions } from "./helpers/fake-deps.ts";
import { sampleChore, sampleDependency, sampleIssue } from "./helpers/fixtures.ts";

const APPROVE = '{"approve":true,"risk":"low","summary":"clean fix","concerns":[]}';
const approved: ReviewVerdict = { approve: true, risk: "low", summary: "ok", concerns: [] };

function input(extra: Partial<ChoreInput> = {}): ChoreInput {
  const chore = sampleChore();
  return { choreId: chore.id, attempt: 1, chore, triageRisk: "low", ...extra };
}

function setup(options: FakeOptions = {}, reply = APPROVE) {
  const world = fakeWorld(options);
  const model = reviewerModel(reply);
  const machine = createChoreMachine({ deps: world.deps, ...reviewerSetup(model) });
  return { world, model, machine };
}

test("mergeDecision table", () => {
  const base: MergeFacts = { checksPassed: true, gate: "OK", review: approved, triageRisk: "low", autoMergeRisk: "low" };
  const cases: [Partial<MergeFacts>, string, boolean][] = [
    [{}, "merged", true],
    [{ checksPassed: false }, "rejected_checks", false],
    [{ gate: "ERROR" }, "gate_failed", false],
    [{ gate: "TIMEOUT" }, "needs_human", false],
    [{ gate: "WARN" }, "needs_human", false],
    [{ review: undefined }, "needs_human", false],
    [{ review: { ...approved, approve: false } }, "review_rejected", false],
    [{ review: { ...approved, risk: "medium" } }, "needs_human", false],
    [{ triageRisk: "medium" }, "needs_human", false],
    [{ triageRisk: "medium", autoMergeRisk: "medium" }, "merged", true],
  ];
  for (const [change, status, merge] of cases) {
    const verdict = mergeDecision({ ...base, ...change });
    assert.equal(verdict.status, status, JSON.stringify(change));
    assert.equal(verdict.merge, merge, JSON.stringify(change));
  }
});

test("choreTitle names the rule, file and issue count, or the upgrade", () => {
  assert.equal(choreTitle(sampleChore()), "nightshift: fix javascript:S3504 in lib/router/index.js (2 issues)");
  assert.equal(choreTitle(sampleDependency()), "nightshift: upgrade debug 2.6.9 -> 4.4.1");
});

test("a dependency chore runs the same workflow and records its kind and what", async () => {
  const { world, machine } = setup();
  const chore = sampleDependency();
  const outcome = await machine.run({ choreId: chore.id, attempt: 1, chore, triageRisk: "low" });
  assert.equal(outcome?.status, "merged");
  assert.equal(outcome?.kind, "dependency");
  assert.equal(outcome?.what, "upgrade debug 2.6.9 -> 4.4.1");
  assert.equal(outcome?.rule, undefined);
  assert.ok(world.lines.some((l) => l.startsWith("system: dep-debug-4.4.1: attempt 1 started on nightshift/dep-debug-4.4.1-a1")));
});

test("happy path merges, pulls the base and saves a checkpoint after each superstep", async () => {
  const { world, model, machine } = setup();
  const dir = choreWorkDir(world.deps.cfg.stateDir, input().choreId, 1);
  const outcome = await machine.run(input(), { onEvent: createCheckpointSaver(dir) });
  assert.equal(outcome?.status, "merged", JSON.stringify(outcome));
  assert.equal(outcome?.pr?.number, 12);
  assert.equal(outcome?.gate, "OK");
  assert.equal(outcome?.review?.summary, "clean fix");
  assert.equal(outcome?.tirion?.costUsd, 0.41);
  assert.equal(model.calls, 1);
  assert.deepEqual([world.counts.merge, world.counts.pull, world.counts.push], [1, 1, 1]);
  const log = (await readFile(join(dir, "checkpoints.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(log.length >= 8, `only ${log.length} checkpoints`);
  assert.deepEqual(log[1].completed, ["input", "prepare"]);
  const saved = JSON.parse(await readFile(join(dir, "checkpoint.json"), "utf8"));
  assert.ok(saved.completedNodeIds.includes("merge"));
  assert.ok(world.lines.some((l) => l.startsWith("fixer: sq-s3504-lib-router-index: Tirion succeeded in 3m12s, 3 tool calls, $0.41")));
});

test("failed checks skip publish, gate, review and merge with no model call", async () => {
  const { world, model, machine } = setup({ checksPass: false });
  const outcome = await machine.run(input());
  assert.equal(outcome?.status, "rejected_checks");
  assert.equal(outcome?.pr, undefined);
  assert.equal(model.calls, 0);
  assert.equal(world.counts.pr, undefined);
  assert.equal(world.counts.commit, undefined);
});

test("a failed Tirion run is rejected by checks without running them", async () => {
  const { world, machine } = setup({ tirionStatus: "timed_out" });
  const outcome = await machine.run(input());
  assert.equal(outcome?.status, "rejected_checks");
  assert.deepEqual(outcome?.checks?.reasons, ["Tirion timed_out (exit 1)"]);
  assert.equal(world.counts.checks, undefined);
});

test("gate ERROR gives gate_failed with the new issues and no review", async () => {
  const { world, model, machine } = setup({ gate: "ERROR", prIssues: [sampleIssue("N1", 3)] });
  const outcome = await machine.run(input());
  assert.equal(outcome?.status, "gate_failed");
  assert.deepEqual(outcome?.newIssues?.map((i) => i.key), ["N1"]);
  assert.equal(model.calls, 0);
  assert.deepEqual(world.labels, ["#12 needs-human"]);
});

test("a reviewer rejection labels the PR needs-human and leaves it open", async () => {
  const { world, machine } = setup({}, '{"approve":false,"risk":"medium","summary":"changes behaviour","concerns":["x"]}');
  const outcome = await machine.run(input());
  assert.equal(outcome?.status, "review_rejected");
  assert.deepEqual(world.labels, ["#12 needs-human"]);
  assert.equal(world.counts.merge, undefined);
});

test("prepare installs dependencies in the worktree and a failed install stops the chore before Tirion", async () => {
  const ok = setup();
  await ok.machine.run(input());
  assert.equal(ok.world.counts.install, 1);
  assert.ok(ok.world.lines.includes("system: sq-s3504-lib-router-index: install finished"));
  const bad = setup({ installOk: false });
  const outcome = await bad.machine.run(input());
  assert.equal(outcome?.status, "error");
  assert.match(outcome?.error ?? "", /prepare: .*install failed \(exit 1\)/);
  assert.equal(bad.world.counts.fix, undefined);
});

test("a tool failure becomes an error outcome", async () => {
  const { machine } = setup({ fix: async () => Promise.reject(new Error("tirion not installed")) });
  const outcome = await machine.run(input());
  assert.equal(outcome?.status, "error");
  assert.match(outcome?.error ?? "", /fix: .*tirion not installed/);
});

test("stepPosition names the next step and its number of 9", () => {
  const cp = { id: "c", phase: "after_superstep", superstep: 1, createdAt: "", completedNodeIds: ["input", "prepare"], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["fix"], state: {} } as const;
  assert.deepEqual(stepPosition(cp), { name: "fix", k: 3 });
});
