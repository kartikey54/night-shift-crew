import { test } from "node:test";
import assert from "node:assert/strict";
import { guardDependencyDiff, guardDiff, isTestFile, lintCommand, runChecks, summarizeTests } from "../src/checks.ts";
import type { NumstatRow } from "../src/git.ts";
import { fakeProc } from "./helpers/fake-proc.ts";
import { sampleChore, sampleConfig, sampleDependency } from "./helpers/fixtures.ts";

const FILE = "lib/router/index.js";

function row(file: string, added = 1, removed = 1, status: NumstatRow["status"] = "M"): NumstatRow {
  return { file, added, removed, status };
}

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
  assert.deepEqual(calls.map((c) => c.args[1]), [`npx eslint '${FILE}'`, "npm test --silent"]);
  assert.equal(result.passed, false);
  assert.deepEqual(result.reasons, ["tests failed (exit 1): 3 passing, 1 failing"]);
  assert.equal(result.lintSummary, "lint passed on 1 file(s)");
  assert.equal(result.testTail.split("\n").length, 60);
  assert.equal(result.added, 1);
});

test("runChecks treats a missing linter as skipped, not failed", async () => {
  const { run } = fakeProc((c) => (c.args[1]?.startsWith("npx eslint") ? { code: 127, stderr: "sh: npx: command not found" } : undefined));
  const result = await runChecks({ worktree: "/wt", rows: [row(FILE)], chore: sampleChore(), cfg: sampleConfig(), run });
  assert.equal(result.passed, true);
  assert.equal(result.lintSummary, "lint skipped: linter not available");
});
