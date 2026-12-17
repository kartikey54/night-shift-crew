import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { choreTitle } from "../src/chores.ts";
import { choreWorkDir, createCheckpointSaver, createChoreMachine, finalRisk, mergeDecision, prBody, stepPosition, tirionIncomplete, type ChoreInput, type MergeFacts } from "../src/chore-workflow.ts";
import type { ReviewVerdict, Risk } from "../src/agents.ts";
import { fakeWorld, passingChecks, reviewerModel, reviewerSetup, tirionResult, type FakeOptions } from "./helpers/fake-deps.ts";
import { sampleChore, sampleDependency, sampleGateChore, sampleIssue } from "./helpers/fixtures.ts";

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

test("a rate-limited fixer waits and retries inside the same workflow step", async () => {
  const { world, machine } = setup();
  const original = world.deps.tirion.fix;
  const reqs: [number, boolean][] = [];
  const waits: unknown[] = [];
  world.deps.pause = async (...args) => void waits.push(args);
  world.deps.tirion.fix = async (req) => {
    reqs.push([req.attempt, req.resume]);
    const result = await original(req);
    return reqs.length === 1 ? { ...result, status: "failed", rateLimitMs: 5000 } : result;
  };
  const chore = input();
  assert.equal((await machine.run(chore))?.status, "merged");
  assert.deepEqual(reqs, [[1, false], [1, true]]);
  assert.deepEqual(waits, [["fixer", 5000, chore.choreId]]);
});

test("mergeDecision table", () => {
  const base: MergeFacts = { checksPassed: true, gate: "OK", review: approved, triageRisk: "low", autoMergeRisk: "low", files: ["lib/a.js"] };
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
    [{ triageRisk: "high", files: ["test/a.js", "examples/b/index.js"] }, "merged", true],
    [{ triageRisk: "high", files: ["test/a.js", "lib/a.js"] }, "needs_human", false],
    [{ triageRisk: "high", files: [] }, "needs_human", false],
    [{ triageRisk: "high", files: ["test/a.js"], review: { ...approved, approve: false } }, "review_rejected", false],
    [{ triageRisk: "low", files: ["test/a.js"], review: { ...approved, risk: "medium" } }, "needs_human", false],
  ];
  for (const [change, status, merge] of cases) {
    const verdict = mergeDecision({ ...base, ...change });
    assert.equal(verdict.status, status, JSON.stringify(change));
    assert.equal(verdict.merge, merge, JSON.stringify(change));
  }
});

test("finalRisk table: the reviewer's lower risk wins only for approved test-only changes", () => {
  const review = (risk: ReviewVerdict["risk"], approve = true): ReviewVerdict => ({ ...approved, risk, approve });
  const cases: [string, Risk, ReviewVerdict, string[], Risk][] = [
    ["approved, lower, test only", "high", review("low"), ["test/a.js"], "low"],
    ["approved, lower, examples only", "medium", review("low"), ["examples/x/index.js"], "low"],
    ["approved, lower, test and examples", "high", review("medium"), ["test/a.js", "examples/b.js"], "medium"],
    ["approved, lower, touches lib", "high", review("low"), ["test/a.js", "lib/a.js"], "high"],
    ["approved, lower, a lib path that mentions test", "high", review("low"), ["lib/test/a.js"], "high"],
    ["not approved, lower, test only", "high", review("low", false), ["test/a.js"], "high"],
    ["approved, lower, no files", "high", review("low"), [], "high"],
    ["reviewer higher, test only", "low", review("high"), ["test/a.js"], "high"],
    ["reviewer higher, lib", "low", review("medium"), ["lib/a.js"], "medium"],
    ["equal", "medium", review("medium"), ["lib/a.js"], "medium"],
  ];
  for (const [name, triage, verdict, files, expected] of cases) assert.equal(finalRisk(triage, verdict, files), expected, name);
});

test("a merge held for risk explains both ratings", () => {
  const verdict = mergeDecision({ checksPassed: true, gate: "OK", review: approved, triageRisk: "high", autoMergeRisk: "low", files: ["lib/a.js"] });
  assert.equal(verdict.why, "risk high (triage high, reviewer low) is above low");
});

test("a test-only Sonar fix that triage rated high merges when the reviewer approves it as low", async () => {
  const { world, machine } = setup();
  world.deps.checks = async () => ({ ...passingChecks(), files: ["test/app.router.js"] });
  const chore = sampleChore({ id: "sq-s5332-test-app-router", rule: "javascript:S5332", file: "test/app.router.js", types: ["VULNERABILITY"] });
  const outcome = await machine.run({ choreId: chore.id, attempt: 1, chore, triageRisk: "high" });
  assert.equal(outcome?.status, "merged", outcome?.why);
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

test("a later attempt that merges closes the earlier attempts' open PRs, a first attempt closes none", async () => {
  const { world, machine } = setup();
  assert.equal((await machine.run(input({ attempt: 3 })))?.status, "merged");
  assert.deepEqual(world.superseded, [["nightshift/sq-s3504-lib-router-index-a1", "nightshift/sq-s3504-lib-router-index-a2"]]);
  assert.ok(world.lines.includes("merger: sq-s3504-lib-router-index: closed #11 as superseded by #12"));
  const first = setup();
  await first.machine.run(input());
  assert.deepEqual(first.world.superseded, []);
});

test("a gate chore runs the normal workflow, and its medium risk holds the merge above a low ceiling", async () => {
  const { world, machine } = setup();
  const chore = sampleGateChore();
  const outcome = await machine.run({ choreId: chore.id, attempt: 1, chore, triageRisk: "medium" });
  assert.equal(outcome?.kind, "gate");
  assert.equal(outcome?.what, "fix the quality gate on main: new_duplicated_lines_density 4.2 (threshold 3)");
  assert.equal(outcome?.source, "SonarQube quality gate on main failed: new_duplicated_lines_density 4.2 (threshold 3)");
  assert.equal(outcome?.status, "needs_human");
  assert.match(outcome?.why ?? "", /risk medium/);
  assert.deepEqual(world.labels, ["#12 needs-human"]);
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

function incompleteSetup() {
  const s = setup();
  const bodies: string[] = [];
  const ensurePr = s.world.deps.github.ensurePr;
  s.world.deps.github.ensurePr = async (req) => (bodies.push(req.body), ensurePr(req));
  s.world.deps.tirion.fix = async () => ({ ...tirionResult("failed"), outcome: "incomplete", finalText: "One-line fix.\nUnrelated tests were flaky here." });
  return { ...s, bodies };
}

test("Tirion incomplete with a diff runs the crew's checks and puts its note in the PR body", async () => {
  const { world, machine, bodies } = incompleteSetup();
  const outcome = await machine.run(input());
  assert.equal(outcome?.status, "merged", outcome?.why);
  assert.equal(world.counts.checks, 1);
  assert.ok(world.lines.includes("checker: sq-s3504-lib-router-index: Tirion reported incomplete; the crew's own checks decide"));
  assert.match(bodies[0] ?? "", /### Tirion's note\n[^\n]+\n\n> One-line fix\.\n> Unrelated tests were flaky here\./);
});

test("Tirion incomplete with an empty diff is a failed check without running checks", async () => {
  const { world, machine } = incompleteSetup();
  world.deps.git.diffNumstat = async () => [];
  const outcome = await machine.run(input());
  assert.equal(outcome?.status, "rejected_checks");
  assert.deepEqual(outcome?.checks?.reasons, ["Tirion failed (exit 1)"]);
  assert.equal(world.counts.checks, undefined);
  assert.ok(!world.lines.some((l) => l.includes("reported incomplete")));
});

test("tirionIncomplete accepts only a normal incomplete finish", () => {
  const incomplete = { ...tirionResult("failed"), outcome: "incomplete" };
  assert.equal(tirionIncomplete(incomplete), true);
  assert.equal(tirionIncomplete({ ...incomplete, status: "timed_out" }), false);
  assert.equal(tirionIncomplete({ ...incomplete, status: "cancelled" }), false);
  assert.equal(tirionIncomplete({ ...incomplete, rateLimitMs: 5000 }), false);
  assert.equal(tirionIncomplete({ ...incomplete, outcome: "crashed" }), false);
  assert.equal(tirionIncomplete(tirionResult("failed")), false);
});

test("a PR body without a Tirion note has no note section", () => {
  assert.doesNotMatch(prBody(sampleChore(), passingChecks()), /Tirion's note/);
});

test("a PR body names the flaky tests when a rerun passed", () => {
  const rerun = { reruns: 1, allowed: 1, passed: true, firstSummary: "tests failed (exit 1)", firstTail: "", flakyTests: ["app.router 404"] };
  assert.match(prBody(sampleChore(), { ...passingChecks(), rerun }), /flaky tests \(failed on the first run, passed on rerun\): `app\.router 404`/);
  assert.doesNotMatch(prBody(sampleChore(), passingChecks()), /flaky/);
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
