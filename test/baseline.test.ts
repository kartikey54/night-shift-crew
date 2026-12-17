import { test } from "node:test";
import assert from "node:assert/strict";
import { baselineFinishedLine, runBaseline, type BaselineDeps } from "../src/baseline.ts";
import type { InstallResult } from "../src/install.ts";
import type { ProcResult } from "../src/proc.ts";
import { fakeProc } from "./helpers/fake-proc.ts";
import { sampleConfig } from "./helpers/fixtures.ts";

const AT = new Date("2026-12-17T01:02:00Z");
const INSTALLED: InstallResult = { ran: true, ok: true, summary: "install finished", tail: "" };

interface Setup {
  deps: BaselineDeps;
  calls: string[];
}

/** `tests` answers every test run, or each run in order with the last one repeated. */
function setup(tests: Partial<ProcResult> | Partial<ProcResult>[], install = INSTALLED, addFails = false): Setup {
  const calls: string[] = [];
  const runs = Array.isArray(tests) ? tests : [tests];
  let next = 0;
  const { run } = fakeProc((c) => (calls.push(`run ${c.args.join(" ")} in ${c.cwd}`), runs[Math.min(next++, runs.length - 1)]));
  const cfg = { ...sampleConfig(), stateDir: "/state" };
  const deps: BaselineDeps = {
    git: {
      addBaseWorktree: async (name) => {
        calls.push(`add ${name}`);
        if (addFails) throw new Error("git fetch origin main failed: could not resolve host");
        return `/state/worktrees/${name}`;
      },
      removeWorktree: async (path) => void calls.push(`remove ${path}`),
    },
    install: async (worktree, workDir) => (calls.push(`install ${worktree} stamp in ${workDir}`), install),
    cfg,
    now: () => AT,
    run,
  };
  return { deps, calls };
}

test("a green baseline installs and runs the configured test command in a base worktree, then removes it", async () => {
  const { deps, calls } = setup({ stdout: "1290 passing (2s)\n" });
  const result = await runBaseline(deps);
  assert.deepEqual(result, { at: AT.toISOString(), status: "passed", testSummary: "tests passed: 1290 passing", testTail: "1290 passing (2s)" });
  assert.deepEqual(calls, [
    "add baseline",
    "install /state/worktrees/baseline stamp in /state/baseline",
    "run -c npm test --silent in /state/worktrees/baseline",
    "remove /state/worktrees/baseline",
  ]);
});

test("a red or timed out baseline keeps the test summary as the reason and the tail", async () => {
  const red = await runBaseline(setup({ code: 1, stdout: "1230 passing\n60 failing\n1) res.sendFile 404" }).deps);
  assert.equal(red.status, "failed");
  assert.equal(red.reason, "tests failed (exit 1): 1230 passing, 60 failing");
  assert.match(red.testTail, /res\.sendFile 404/);
  const { deps, calls } = setup({ code: 143, timedOut: true, stdout: "1230 passing\n60 failing" });
  const slow = await runBaseline(deps);
  assert.equal(slow.status, "timed_out");
  assert.equal(slow.reason, "tests timed out: 1230 passing, 60 failing");
  assert.equal(calls.at(-1), "remove /state/worktrees/baseline");
});

const FLAKY_RUN = { code: 1, stdout: "  1289 passing\n  1 failing\n\n  1) res.sendFile\n       should 404:\n     Error: expected 404, got 500\n" };
const GREEN_RUN = { stdout: "  1290 passing\n" };

test("a baseline that passes only on a rerun is green and records the flaky tests", async () => {
  const { deps, calls } = setup([FLAKY_RUN, GREEN_RUN]);
  const result = await runBaseline(deps);
  assert.equal(result.status, "passed");
  assert.equal(result.reason, undefined);
  assert.equal(result.testSummary, "tests passed on rerun 1 of 1 (first run: 1289 passing, 1 failing)");
  assert.deepEqual([result.rerun?.reruns, result.rerun?.allowed, result.rerun?.passed, result.rerun?.flakyTests], [1, 1, true, ["res.sendFile"]]);
  assert.match(result.rerun?.firstTail ?? "", /expected 404, got 500/);
  assert.equal(calls.filter((c) => c.startsWith("run ")).length, 2);
  assert.equal(calls.at(-1), "remove /state/worktrees/baseline");
});

test("a baseline red on every rerun fails with the last run and records no rerun", async () => {
  const { deps, calls } = setup([FLAKY_RUN, { code: 1, stdout: "  1288 passing\n  2 failing\n" }]);
  deps.cfg.shift.testReruns = 2;
  const result = await runBaseline(deps);
  assert.deepEqual([result.status, result.reason, result.rerun], ["failed", "tests failed (exit 1): 1288 passing, 2 failing", undefined]);
  assert.equal(calls.filter((c) => c.startsWith("run ")).length, 3);
});

test("a baseline with testReruns 0 runs the tests once", async () => {
  const { deps, calls } = setup([FLAKY_RUN, GREEN_RUN]);
  deps.cfg.shift.testReruns = 0;
  const result = await runBaseline(deps);
  assert.equal(result.status, "failed");
  assert.equal(calls.filter((c) => c.startsWith("run ")).length, 1);
});

test("baseline.finished names the flaky tests only when the baseline passed on a rerun", async () => {
  const plain = baselineFinishedLine("main", await runBaseline(setup(GREEN_RUN).deps));
  assert.deepEqual(plain, { message: "baseline on main: tests passed: 1290 passing", data: { status: "passed", testSummary: "tests passed: 1290 passing" } });
  const flaky = baselineFinishedLine("main", await runBaseline(setup([FLAKY_RUN, GREEN_RUN]).deps));
  assert.equal(flaky.message, "baseline on main: tests passed on rerun 1 of 1 (first run: 1289 passing, 1 failing); flaky: res.sendFile");
  assert.deepEqual(flaky.data.rerun, { reruns: 1, allowed: 1, flakyTests: ["res.sendFile"] });
  const untitled = baselineFinishedLine("main", await runBaseline(setup([{ code: 1 }, GREEN_RUN]).deps));
  assert.match(untitled.message, /; flaky: titles not printed$/);
});

test("a failed install is a red baseline and the tests do not run", async () => {
  const { deps, calls } = setup({}, { ran: true, ok: false, summary: "install failed (exit 1)", tail: "npm ERR! boom" });
  const result = await runBaseline(deps);
  assert.deepEqual([result.status, result.reason, result.testSummary, result.testTail], ["failed", "install failed (exit 1)", "not run", "npm ERR! boom"]);
  assert.ok(!calls.some((c) => c.startsWith("run ")));
  assert.equal(calls.at(-1), "remove /state/worktrees/baseline");
});

test("a git failure is recorded as an error instead of thrown", async () => {
  const result = await runBaseline(setup({}, INSTALLED, true).deps);
  assert.equal(result.status, "error");
  assert.equal(result.reason, "baseline could not run: git fetch origin main failed: could not resolve host");
});
