import { test } from "node:test";
import assert from "node:assert/strict";
import { failingTests, guardChore, guardDependencyDiff, guardDiff, isTestFile, lintCommand, runChecks, summarizeTests } from "../src/checks.ts";
import type { Config } from "../src/config.ts";
import type { NumstatRow } from "../src/git.ts";
import type { ProcResult } from "../src/proc.ts";
import { fakeProc, type Call } from "./helpers/fake-proc.ts";
import { sampleChore, sampleConfig, sampleDependency, sampleGateChore } from "./helpers/fixtures.ts";

const FILE = "lib/router/index.js";

function row(file: string, added = 1, removed = 1, status: NumstatRow["status"] = "M"): NumstatRow {
  return { file, added, removed, status };
}

test("the guard for a gate chore allows only the files its prompt names, tests included", () => {
  const chore = sampleGateChore();
  assert.deepEqual(guardChore(chore, [row(FILE), row("lib/router/route.js")], 120), []);
  assert.deepEqual(guardChore(chore, [row(FILE), row("test/router.js")], 120), ["file not named in the gate chore changed: test/router.js"]);
  assert.deepEqual(guardChore(chore, [row(FILE), row("package-lock.json")], 120), ["lockfile changed: package-lock.json"]);
});

test("guardDiff passes a small change to the chore file plus a needed test", () => {
  assert.deepEqual(guardDiff([row(FILE), row("test/router.js", 5, 0)], [FILE], 120), []);
});

test("guardDiff rejects no change, lockfiles, deleted tests, outside files and big diffs", () => {
  assert.deepEqual(guardDiff([], [FILE], 120), ["no file changed"]);
  assert.deepEqual(guardDiff([row(FILE), row("package-lock.json")], [FILE], 120), ["lockfile changed: package-lock.json"]);
  assert.deepEqual(guardDiff([row(FILE), row("test/app.js", 0, 30, "D")], [FILE], 120), ["test file deleted: test/app.js"]);
  assert.deepEqual(guardDiff([row(FILE), row("lib/other.js")], [FILE], 120), ["file outside the chore changed: lib/other.js"]);
  assert.deepEqual(guardDiff([row(FILE, 100, 30)], [FILE], 120), ["130 changed lines is over the limit of 120"]);
});

test("guardDependencyDiff needs package.json, refuses lockfiles and files outside lib/, test/ and examples/", () => {
  assert.deepEqual(guardDependencyDiff([row("package.json"), row("lib/a.js"), row("test/a.js"), row("examples/x/index.js")], 120), []);
  assert.deepEqual(guardDependencyDiff([], 120), ["no file changed"]);
  assert.deepEqual(guardDependencyDiff([row("lib/a.js")], 120), ["package.json did not change"]);
  assert.deepEqual(guardDependencyDiff([row("package.json"), row("package-lock.json")], 120), ["lockfile changed: package-lock.json"]);
  assert.deepEqual(guardDependencyDiff([row("package.json"), row("README.md")], 120), ["file outside package.json, lib/, test/ and examples/ changed: README.md"]);
  assert.deepEqual(guardDependencyDiff([row("package.json"), row("lib/a.js", 100, 30)], 120), ["132 changed lines is over the limit of 120"]);
});

test("runChecks reinstalls for a dependency chore and stops when the reinstall fails", async () => {
  const rows = [row("package.json")];
  const ok = fakeProc();
  let reinstalls = 0;
  const reinstall = async () => (reinstalls++, { ran: true, ok: true, summary: "install finished", tail: "" });
  const passed = await runChecks({ worktree: "/wt", rows, chore: sampleDependency(), cfg: sampleConfig(), reinstall, run: ok.run });
  assert.equal(passed.passed, true);
  assert.equal(reinstalls, 1);
  assert.deepEqual(ok.calls.map((c) => c.args[1]), ["npm test --silent"]);
  const bad = fakeProc();
  const failing = async () => ({ ran: true, ok: false, summary: "install failed (exit 1)", tail: "npm ERR! 404" });
  const failed = await runChecks({ worktree: "/wt", rows, chore: sampleDependency(), cfg: sampleConfig(), reinstall: failing, run: bad.run });
  assert.deepEqual([failed.passed, failed.reasons, failed.testTail], [false, ["install failed (exit 1)"], "npm ERR! 404"]);
  assert.equal(bad.calls.length, 0);
});

test("isTestFile and lintCommand", () => {
  assert.ok(isTestFile("test/a.js"));
  assert.ok(isTestFile("lib/a.spec.ts"));
  assert.ok(!isTestFile("lib/testing.js"));
  assert.equal(lintCommand("npx eslint {files}", ["a.js", "it's.js"]), `npx eslint 'a.js' 'it'\\''s.js'`);
});

test("summarizeTests reads mocha and node:test counts", () => {
  assert.equal(summarizeTests({ code: 0, stdout: "  1200 passing (3s)\n", stderr: "", timedOut: false }), "tests passed: 1200 passing");
  assert.equal(summarizeTests({ code: 1, stdout: "# pass 3\n# fail 1\n", stderr: "", timedOut: false }), "tests failed (exit 1): 3 passing, 1 failing");
  assert.equal(summarizeTests({ code: 1, stdout: "", stderr: "", timedOut: true }), "tests timed out");
});

test("summarizeTests reads jest counts and skips words without a number in front", () => {
  const jest = "Tests: passing soon\nTests:       2 failed, 1 skipped, 40 passed, 43 total\n";
  assert.equal(summarizeTests({ code: 1, stdout: jest, stderr: "", timedOut: false }), "tests failed (exit 1): 40 passing, 2 failing");
  assert.equal(summarizeTests({ code: 0, stdout: "Tests:7 passed", stderr: "x passed\n", timedOut: false }), "tests passed: 7 passing");
  assert.equal(summarizeTests({ code: 0, stdout: "Tests: none\n5 passed", stderr: "", timedOut: false }), "tests passed");
  assert.equal(summarizeTests({ code: 0, stdout: "all passing, 12 passing", stderr: "3 failing", timedOut: false }), "tests passed: 12 passing, 3 failing");
});

test("summarizeTests stays fast on long digit runs and long Tests: lines", () => {
  const stdout = `${"1".repeat(50_000)}x\nTests:${" 1".repeat(50_000)}`;
  const started = Date.now();
  assert.equal(summarizeTests({ code: 0, stdout, stderr: "", timedOut: false }), "tests passed");
  assert.ok(Date.now() - started < 1000);
});

test("runChecks skips commands when the guard fails", async () => {
  const { run, calls } = fakeProc();
  const result = await runChecks({ worktree: "/wt", rows: [], chore: sampleChore(), cfg: sampleConfig(), run });
  assert.equal(result.passed, false);
  assert.equal(calls.length, 0);
});

test("runChecks runs lint on changed files and tests without installing, keeping output tails", async () => {
  const longOutput = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const { run, calls } = fakeProc((c) => (c.args[1]?.startsWith("npm test") ? { code: 1, stdout: `${longOutput}\n  3 passing\n  1 failing\n` } : undefined));
  let reinstalls = 0;
  const reinstall = async () => (reinstalls++, { ran: true, ok: true, summary: "install finished", tail: "" });
  const result = await runChecks({ worktree: "/wt", rows: [row(FILE)], chore: sampleChore(), cfg: sampleConfig(), reinstall, run });
  assert.equal(reinstalls, 0, "a Sonar chore never reinstalls");
  assert.deepEqual(calls.map((c) => c.args[1]), [`npx eslint '${FILE}'`, "npm test --silent", "npm test --silent"], "a red test run is rerun once by default");
  assert.equal(result.passed, false);
  assert.deepEqual(result.reasons, ["tests failed (exit 1): 3 passing, 1 failing"]);
  assert.equal(result.lintSummary, "lint passed on 1 file(s)");
  assert.equal(result.testTail.split("\n").length, 60);
  assert.equal(result.added, 1);
});

const FLAKY_RUN = { code: 1, stdout: "  1289 passing\n  1 failing\n\n  1) app.router\n       should 404:\n     Error: expected 404, got 401\n" };
const GREEN_RUN = { code: 0, stdout: "  1290 passing\n" };

/** A fake whose test command answers from `runs` in order, repeating the last one. */
function testRuns(...runs: Partial<ProcResult>[]): ReturnType<typeof fakeProc> {
  let next = 0;
  return fakeProc((c) => (c.args[1]?.startsWith("npm test") ? runs[Math.min(next++, runs.length - 1)] : undefined));
}

function withReruns(testReruns: number): Config {
  const cfg = sampleConfig();
  cfg.shift.testReruns = testReruns;
  return cfg;
}

function testCalls(calls: readonly Call[]): number {
  return calls.filter((c) => c.args[1]?.startsWith("npm test")).length;
}

test("runChecks passes when a rerun of a failing test run passes, keeping the first run's failures", async () => {
  const { run, calls } = testRuns(FLAKY_RUN, GREEN_RUN);
  const result = await runChecks({ worktree: "/wt", rows: [row(FILE)], chore: sampleChore(), cfg: sampleConfig(), run });
  assert.equal(testCalls(calls), 2);
  assert.equal(result.passed, true);
  assert.equal(result.testSummary, "tests passed on rerun 1 of 1 (first run: 1289 passing, 1 failing)");
  assert.deepEqual(result.rerun?.flakyTests, ["app.router"]);
  assert.equal(result.rerun?.passed, true);
  assert.match(result.rerun?.firstTail ?? "", /expected 404, got 401/);
});

test("runChecks fails with the last run when every rerun fails", async () => {
  const { run, calls } = testRuns(FLAKY_RUN, { code: 1, stdout: "  1288 passing\n  2 failing\n" });
  const result = await runChecks({ worktree: "/wt", rows: [row(FILE)], chore: sampleChore(), cfg: withReruns(2), run });
  assert.equal(testCalls(calls), 3);
  assert.equal(result.passed, false);
  assert.deepEqual(result.reasons, ["tests failed (exit 1): 1288 passing, 2 failing"]);
  assert.deepEqual([result.rerun?.reruns, result.rerun?.passed], [2, false]);
});

test("runChecks does not rerun a test run that timed out", async () => {
  const { run, calls } = testRuns({ code: 1, timedOut: true }, GREEN_RUN);
  const result = await runChecks({ worktree: "/wt", rows: [row(FILE)], chore: sampleChore(), cfg: sampleConfig(), run });
  assert.equal(testCalls(calls), 1);
  assert.deepEqual([result.passed, result.reasons, result.rerun], [false, ["tests timed out"], undefined]);
});

test("runChecks with testReruns 0 rejects on the first failing run", async () => {
  const { run, calls } = testRuns(FLAKY_RUN, GREEN_RUN);
  const result = await runChecks({ worktree: "/wt", rows: [row(FILE)], chore: sampleChore(), cfg: withReruns(0), run });
  assert.equal(testCalls(calls), 1);
  assert.deepEqual([result.passed, result.reasons, result.rerun], [false, ["tests failed (exit 1): 1289 passing, 1 failing"], undefined]);
});

test("failingTests reads mocha titles once per number and keeps at most 5", () => {
  const inline = Array.from({ length: 7 }, (_, i) => `      ${i + 1}) test ${i + 1}`).join("\n");
  assert.deepEqual(failingTests(`${inline}\n\n  1) suite\n       test 1:\n`), ["test 1", "test 2", "test 3", "test 4", "test 5"]);
  assert.deepEqual(failingTests("# fail 1\nnot ok 1 - x\n"), []);
});

test("runChecks treats a missing linter as skipped, not failed", async () => {
  const { run } = fakeProc((c) => (c.args[1]?.startsWith("npx eslint") ? { code: 127, stderr: "sh: npx: command not found" } : undefined));
  const result = await runChecks({ worktree: "/wt", rows: [row(FILE)], chore: sampleChore(), cfg: sampleConfig(), run });
  assert.equal(result.passed, true);
  assert.equal(result.lintSummary, "lint skipped: linter not available");
});
