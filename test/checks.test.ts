import { test } from "node:test";
import assert from "node:assert/strict";
import { guardDiff, isTestFile, lintCommand, runChecks, summarizeTests } from "../src/checks.ts";
import type { NumstatRow } from "../src/git.ts";
import { fakeProc } from "./helpers/fake-proc.ts";
import { sampleConfig } from "./helpers/fixtures.ts";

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

test("runChecks skips commands when the guard fails", async () => {
  const { run, calls } = fakeProc();
  const result = await runChecks({ worktree: "/wt", rows: [], choreFiles: [FILE], cfg: sampleConfig(), run });
  assert.equal(result.passed, false);
  assert.equal(calls.length, 0);
});

test("runChecks runs install, lint on changed files and tests, keeping output tails", async () => {
  const longOutput = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const { run, calls } = fakeProc((c) => (c.args[1]?.startsWith("npm test") ? { code: 1, stdout: `${longOutput}\n  3 passing\n  1 failing\n` } : undefined));
  const result = await runChecks({ worktree: "/wt", rows: [row(FILE)], choreFiles: [FILE], cfg: sampleConfig(), run });
  assert.deepEqual(calls.map((c) => c.args[1]), ["npm ci --no-audit --no-fund --silent", `npx eslint '${FILE}'`, "npm test --silent"]);
  assert.equal(result.passed, false);
  assert.deepEqual(result.reasons, ["tests failed (exit 1): 3 passing, 1 failing"]);
  assert.equal(result.lintSummary, "lint passed on 1 file(s)");
  assert.equal(result.testTail.split("\n").length, 60);
  assert.equal(result.added, 1);
});

test("runChecks treats a missing linter as skipped, not failed", async () => {
  const { run } = fakeProc((c) => (c.args[1]?.startsWith("npx eslint") ? { code: 127, stderr: "sh: npx: command not found" } : undefined));
  const result = await runChecks({ worktree: "/wt", rows: [row(FILE)], choreFiles: [FILE], cfg: sampleConfig(), run });
  assert.equal(result.passed, true);
  assert.equal(result.lintSummary, "lint skipped: linter not available");
});
