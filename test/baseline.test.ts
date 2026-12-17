import { test } from "node:test";
import assert from "node:assert/strict";
import { runBaseline, type BaselineDeps } from "../src/baseline.ts";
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

function setup(tests: Partial<ProcResult>, install = INSTALLED, addFails = false): Setup {
  const calls: string[] = [];
  const { run } = fakeProc((c) => (calls.push(`run ${c.args.join(" ")} in ${c.cwd}`), tests));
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
