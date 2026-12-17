import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TriageResult } from "../src/agents.ts";
import type { BaselineResult } from "../src/baseline.ts";
import type { DependencyChore } from "../src/chores.ts";
import { choreWorkDir, type ChoreInput, type ChoreMachine, type ChoreOutcome, type ChoreRunOptions, type ChoreStatus } from "../src/chore-workflow.ts";
import type { Config } from "../src/config.ts";
import { parseIssuesPage, type GateReport, type SonarClient } from "../src/sonar.ts";
import {
  loadShift,
  mergeScan,
  newShift,
  nextWork,
  resumeShift,
  retryItem,
  runShift,
  saveShift,
  shouldStop,
  startShift,
  type QueueItem,
  type ShiftEnv,
  type ShiftState,
} from "../src/shift.ts";
import { writeJsonAtomic } from "../src/store.ts";
import { memoryLog, passingChecks } from "./helpers/fake-deps.ts";
import { sampleChore, sampleConfig, sampleDependency } from "./helpers/fixtures.ts";

const START = new Date("2026-12-16T23:00:00Z");

function outcome(input: ChoreInput, status: ChoreStatus): ChoreOutcome {
  const checks = passingChecks(status !== "rejected_checks");
  return { choreId: input.choreId, attempt: input.attempt, kind: input.chore?.kind ?? "sonar", what: input.choreId, status, why: status, checks, tirion: null, startedAt: "", finishedAt: "" };
}

interface Harness {
  env: ShiftEnv;
  cfg: Config;
  runs: { input: ChoreInput; options: ChoreRunOptions }[];
  lines: string[];
  said: string[];
  reports: ShiftState[];
  controller: AbortController;
  clock: { t: number };
  baselines: number;
  baseline: BaselineResult;
}

const GREEN: BaselineResult = { at: START.toISOString(), status: "passed", testSummary: "tests passed: 1290 passing", testTail: "1290 passing (2s)" };
const RED: BaselineResult = { at: START.toISOString(), status: "timed_out", testSummary: "tests timed out: 1230 passing, 60 failing", reason: "tests timed out: 1230 passing, 60 failing", testTail: "60 failing\n1) res.sendFile 404" };

function sonarWith(files: string[]): SonarClient {
  const raw = files.map((file, i) => ({ key: `K${i}`, rule: "javascript:S3504", severity: "MAJOR", type: "CODE_SMELL", message: "var", component: `p:${file}`, line: i + 1 }));
  return {
    openIssues: async () => parseIssuesPage({ issues: raw }).issues,
    prIssues: async () => [],
    ruleName: async () => "Use let or const",
    gate: async () => "OK",
    gateReport: async () => ({ status: "OK", failing: [] }),
    newDuplications: async () => [],
  };
}

async function harness(statuses: ChoreStatus[], files = ["lib/a.js", "lib/b.js"], onRun?: (h: Harness) => void, upgrades: () => Promise<DependencyChore[]> = async () => []): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "ns-shift-"));
  const base = sampleConfig();
  const cfg: Config = { ...base, stateDir: join(dir, "state"), runsDir: join(dir, "runs"), shift: { ...base.shift, maxChores: statuses.length } };
  const clock = { t: START.getTime() };
  const controller = new AbortController();
  const h: Harness = { env: undefined as unknown as ShiftEnv, cfg, runs: [], lines: [], said: [], reports: [], controller, clock, baselines: 0, baseline: GREEN };
  let i = 0;
  const machine: ChoreMachine = {
    workflow: undefined as never,
    run: async (input, options = {}) => {
      h.runs.push({ input, options });
      onRun?.(h);
      if (controller.signal.aborted) return undefined;
      return outcome(input, statuses[i++] ?? "merged");
    },
  };
  const triage = async (_id: string, prompt: string) => {
    const ids = [...prompt.matchAll(/"id": "([^"]+)"/g)].map((m) => m[1]);
    return JSON.stringify({ decisions: ids.map((id) => ({ id, decision: "fix", risk: "low", reason: "easy" })), order: ids });
  };
  h.env = {
    cfg,
    now: () => new Date(clock.t),
    sleep: async (ms) => void (clock.t += ms),
    signal: controller.signal,
    makeLog: () => memoryLog(h.lines),
    makeCrew: () => ({ baseline: async () => (h.baselines++, h.baseline), sonar: sonarWith(files), fileExists: () => true, dependencies: upgrades, triage, machine, writeReport: async (s) => void h.reports.push(s) }),
    say: (t) => void h.said.push(t),
  };
  return h;
}

function item(id: string, attempt = 1): QueueItem {
  return { choreId: id, attempt, chore: sampleChore({ id }), triage: { id, decision: "fix", risk: "low", reason: "" } };
}

test("start refuses when an unfinished shift exists", async () => {
  const h = await harness([]);
  await saveShift(h.cfg.stateDir, newShift(START, 1));
  assert.equal(await startShift(h.env), 1);
  assert.match(h.said[0] ?? "", /unfinished shift.*resume/);
});

test("a shift scouts, triages, runs chores, retries a failed one with its failure, and reports", async () => {
  const h = await harness(["rejected_checks", "merged", "merged"]);
  assert.equal(await startShift(h.env), 0);
  assert.deepEqual(h.runs.map((r) => `${r.input.choreId}#${r.input.attempt}`), ["sq-s3504-lib-a#1", "sq-s3504-lib-b#1", "sq-s3504-lib-a#2"]);
  assert.match(h.runs[2]?.input.priorFailure ?? "", /checks failed: tests failed \(exit 1\)[\s\S]*AssertionError/);
  const state = await loadShift(h.cfg.stateDir);
  assert.equal(state?.finished, true);
  assert.equal(state?.stopReason, "reached 3 chores");
  assert.equal(state?.baseGate, "OK");
  assert.equal(state?.scans[0]?.open, 2);
  assert.equal(h.reports.length, 1);
  assert.ok(h.lines.some((l) => l.includes("sq-s3504-lib-a: rejected checks") && l.includes("queued attempt 2")));
  assert.equal(h.lines.filter((l) => l === "system: Tirion permission mode: auto-approve-ask").length, 1);
  assert.equal(h.baselines, 1);
  assert.deepEqual(state?.baseline, GREEN);
  assert.ok(h.lines.includes("checker: baseline on main: tests passed: 1290 passing"));
});

test("a red baseline ends the shift before any scan or chore, with the reason and the test tail", async () => {
  const h = await harness(["merged"], ["lib/a.js"]);
  h.baseline = RED;
  const events: { event?: string; data?: Record<string, unknown> }[] = [];
  h.env.makeLog = () => ({ line: async (role, message, details = {}) => void (h.lines.push(`${role}: ${message}`), events.push(details)) });
  assert.equal(await startShift(h.env), 0);
  assert.equal(h.runs.length, 0);
  const state = await loadShift(h.cfg.stateDir);
  assert.equal(state?.finished, true);
  assert.equal(state?.scans.length, 0);
  assert.deepEqual(state?.baseline, RED);
  assert.equal(state?.stopReason, "main was red where the crew runs tests, so no chore was attempted");
  assert.equal(h.reports.length, 1);
  assert.deepEqual(events.find((e) => e.event === "baseline.finished")?.data, { status: "timed_out", testSummary: RED.testSummary });
  assert.deepEqual(events.find((e) => e.event === "baseline.failed")?.data, { status: "timed_out", reason: RED.reason, testTail: RED.testTail });
  assert.ok(h.lines.includes("system: main was red where the crew runs tests, so no chore was attempted: tests timed out: 1230 passing, 60 failing"));
});

test("resume does not rerun a recorded baseline, but reruns one a crash interrupted", async () => {
  const green = await harness(["merged"], ["lib/a.js"]);
  await saveShift(green.cfg.stateDir, { ...newShift(START, 6.5), baseline: GREEN });
  assert.equal(await resumeShift(green.env), 0);
  assert.deepEqual([green.baselines, green.runs.length], [0, 1]);
  const red = await harness(["merged"], ["lib/a.js"]);
  await saveShift(red.cfg.stateDir, { ...newShift(START, 6.5), baseline: RED });
  assert.equal(await resumeShift(red.env), 0);
  assert.deepEqual([red.baselines, red.runs.length], [0, 0]);
  assert.equal((await loadShift(red.cfg.stateDir))?.finished, true);
  const crashed = await harness(["merged"], ["lib/a.js"]);
  await saveShift(crashed.cfg.stateDir, newShift(START, 6.5));
  assert.equal(await resumeShift(crashed.env), 0);
  assert.deepEqual([crashed.baselines, crashed.runs.length], [1, 1]);
});

test("a scan queues dependency chores next to Sonar chores, and survives npm outdated failing", async () => {
  const h = await harness(["merged", "merged"], ["lib/a.js"], undefined, async () => [sampleDependency()]);
  assert.equal(await startShift(h.env), 0);
  assert.deepEqual(h.runs.map((r) => [r.input.choreId, r.input.chore.kind]), [["sq-s3504-lib-a", "sonar"], ["dep-debug-4.4.1", "dependency"]]);
  assert.equal(h.runs[1]?.input.triageRisk, "medium", "a major runtime upgrade is at least medium");
  assert.ok(h.lines.includes("scout: 1 open issues in 1 Sonar chores, 1 outdated packages, 2 new, 2 queued"));
  const broken = await harness(["merged"], ["lib/a.js"], undefined, async () => Promise.reject(new Error("npm outdated failed (exit 254)")));
  assert.equal(await startShift(broken.env), 0);
  assert.equal(broken.runs.length, 1);
  assert.ok(broken.lines.some((l) => l.includes("npm outdated failed, no dependency chores this scan")));
});

const RED_GATE: GateReport = {
  status: "ERROR",
  failing: [
    { metric: "new_duplicated_lines_density", comparator: "GT", threshold: "3", actual: "4.2" },
    { metric: "new_reliability_rating", comparator: "GT", threshold: "1", actual: "3" },
  ],
};

/** Answers the gate on main from `reports` in order, repeating the last one. */
function withGateReports(h: Harness, reports: GateReport[]): void {
  let i = 0;
  const makeCrew = h.env.makeCrew;
  h.env.makeCrew = (log, pause) => {
    const crew = makeCrew(log, pause);
    const sonar: SonarClient = {
      ...crew.sonar,
      gateReport: async () => reports[Math.min(i++, reports.length - 1)] ?? { status: "OK", failing: [] },
      newDuplications: async () => [{ file: "lib/router/index.js", newLines: 24, duplications: [[{ file: "lib/router/index.js", from: 40, size: 12 }, { file: "lib/router/route.js", from: 60, size: 12 }]] }],
    };
    return { ...crew, sonar };
  };
}

test("a red gate on main at a rescan queues one gate chore per failing metric, at the front, once per shift", async () => {
  const h = await harness(["merged", "merged", "merged", "merged"], ["lib/a.js"]);
  withGateReports(h, [{ status: "OK", failing: [] }, RED_GATE]);
  assert.equal(await startShift(h.env), 0);
  assert.deepEqual(h.runs.map((r) => r.input.choreId), ["sq-s3504-lib-a", "gate-main-new_duplicated_lines_density", "gate-main-new_reliability_rating"]);
  assert.deepEqual(h.runs.slice(1).map((r) => [r.input.chore.kind, r.input.triageRisk]), [["gate", "medium"], ["gate", "medium"]]);
  const dup = h.runs[1]?.input.chore;
  assert.deepEqual(dup?.kind === "gate" ? dup.files : [], ["lib/router/index.js", "lib/router/route.js"]);
  const state = await loadShift(h.cfg.stateDir);
  assert.deepEqual(state?.baseGateChecks?.slice(0, 3).map((c) => c.status), ["OK", "ERROR", "ERROR"]);
  assert.deepEqual(state?.baseGateChecks?.[1]?.failing, RED_GATE.failing);
  assert.ok(h.lines.includes("sonarqube: quality gate on main is ERROR: new_duplicated_lines_density 4.2 (threshold 3); new_reliability_rating 3 (threshold 1)"));
  assert.deepEqual(h.lines.filter((l) => l.startsWith("scout: queued")), ["scout: queued 2 gate chore(s) at the front of the queue"]);
});

test("a green gate on main queues no gate chore and records the check", async () => {
  const h = await harness(["merged"], ["lib/a.js"]);
  assert.equal(await startShift(h.env), 0);
  assert.deepEqual(h.runs.map((r) => r.input.choreId), ["sq-s3504-lib-a"]);
  const state = await loadShift(h.cfg.stateDir);
  assert.deepEqual(state?.baseGateChecks?.map((c) => c.status), ["OK"]);
  assert.ok(!state?.known.some((id) => id.startsWith("gate-")));
  assert.ok(!h.lines.some((l) => l.includes("is ERROR")));
});

test("repeated prepare errors stop the shift without draining the queue, and recovery retries the third chore", async () => {
  const h = await harness(["merged", "merged", "merged", "merged"], ["lib/a.js", "lib/b.js", "lib/c.js", "lib/d.js"]);
  const makeCrew = h.env.makeCrew;
  let broken = true;
  h.env.makeCrew = (log, pause) => {
    const crew = makeCrew(log, pause);
    return { ...crew, machine: { ...crew.machine, async run(input, options) {
      const result = await crew.machine.run(input, options);
      if (!broken || result === undefined) return result;
      const error = "prepare: git fetch origin main failed: xcrun: Bad CPU type in executable";
      return { ...result, status: "error", error, why: error };
    } } };
  };
  assert.equal(await startShift(h.env), 1);
  const stopped = await loadShift(h.cfg.stateDir);
  assert.equal(stopped?.finished, false);
  assert.equal(stopped?.outcomes.length, 2);
  assert.equal(stopped?.queue.length, 2);
  assert.equal(stopped?.prepareStops?.[0]?.choreId, "sq-s3504-lib-c");
  assert.equal(h.reports.length, 0);
  assert.ok(h.lines.some((l) => l.includes("Stopping for supervisor restart; remaining queue preserved")));
  assert.equal(await runShift(h.env), 1);
  assert.equal((await loadShift(h.cfg.stateDir))?.outcomes.length, 2);
  broken = false;
  assert.equal(await runShift(h.env), 0);
  assert.deepEqual(h.runs.map(({ input }) => input.choreId.slice(-1)), ["a", "b", "c", "c", "c", "d"]);
});

test("a cooldown is recorded, keeps the heartbeat active, and does not burn a chore attempt", async () => {
  const h = await harness(["merged"], ["lib/a.js"]);
  const makeCrew = h.env.makeCrew;
  h.env.makeCrew = (log, pause) => {
    const crew = makeCrew(log, pause);
    return { ...crew, machine: { ...crew.machine, async run(input, options) {
      await pause("fixer", 67_000, input.choreId);
      return crew.machine.run(input, options);
    } } };
  };
  assert.equal(await startShift(h.env), 0);
  const state = await loadShift(h.cfg.stateDir);
  assert.equal(state?.outcomes.length, 1);
  assert.equal(state?.outcomes[0]?.attempt, 1);
  assert.deepEqual(state?.rateLimitPauses, [{ at: START.toISOString(), role: "fixer", waitMs: 67_000, choreId: "sq-s3504-lib-a" }]);
  assert.ok(h.lines.includes("fixer: all models rate limited, pausing 2 min"));
  const events = await readFile(join(h.cfg.runsDir, state!.shiftId, "events.jsonl"), "utf8");
  assert.equal(events.match(/"event":"heartbeat"/g)?.length, 2);
});

test("a shift touches the heartbeat file and tracks the running step from workflow events", async () => {
  const seen: (string | undefined)[] = [];
  const h = await harness(["merged"], ["lib/a.js"]);
  const crew = h.env.makeCrew;
  h.env.makeCrew = (log, pause) => {
    const c = crew(log, pause);
    const run = c.machine.run;
    c.machine = {
      workflow: c.machine.workflow,
      run: async (input, options = {}) => {
        await options.onEvent?.({ kind: "workflow.step.started", nodeId: "fix", timestamp: "", workflowId: "w", workflowRunId: "r", traceId: "t" });
        seen.push((await readFile(join(h.cfg.stateDir, "heartbeat"), "utf8")).trim());
        return run(input, options);
      },
    };
    return c;
  };
  assert.equal(await startShift(h.env), 0);
  assert.equal(seen[0], START.toISOString());
});

test("chaos kills the process once, during fix, after recording it in shift.json", async () => {
  const h = await harness(["merged", "merged"]);
  h.cfg.shift.chaosKillAfterMinutes = 1;
  const kills: (string | undefined)[] = [];
  h.env.kill = () => {
    const saved = JSON.parse(readFileSync(join(h.cfg.stateDir, "shift.json"), "utf8")) as ShiftState;
    kills.push(saved.chaosKill?.step);
  };
  const crew = h.env.makeCrew;
  h.env.makeCrew = (log, pause) => {
    const c = crew(log, pause);
    const run = c.machine.run;
    c.machine = {
      workflow: c.machine.workflow,
      run: async (input, options = {}) => {
        const started = (nodeId: string) => options.onEvent?.({ kind: "workflow.step.started", nodeId, timestamp: "", workflowId: "w", workflowRunId: "r", traceId: "t" });
        await started("prepare");
        h.clock.t += 2 * 60_000;
        const before = kills.length;
        await started("check");
        assert.equal(kills.length, before, "no kill outside fix and gate");
        await started("fix");
        await started("gate");
        return run(input, options);
      },
    };
    return c;
  };
  assert.equal(await startShift(h.env), 0);
  assert.deepEqual(kills, ["fix"], "one kill, and shift.json already recorded it");
  const state = await loadShift(h.cfg.stateDir);
  assert.deepEqual([state?.chaosKill?.choreId, state?.chaosKill?.step], ["sq-s3504-lib-a", "fix"]);
  assert.equal(h.lines.filter((l) => l === "system: chaos: killing this process on purpose (SIGKILL) to test resume").length, 1);
});

test("an idle shift logs a heartbeat, rescans and ends at the end time", async () => {
  const h = await harness([], []);
  h.cfg.shift.maxChores = 5;
  assert.equal(await startShift(h.env), 0);
  assert.ok(h.lines.some((l) => l === "system: nothing to do, SonarQube rescan in 30 min"));
  const state = await loadShift(h.cfg.stateDir);
  assert.equal(state?.stopReason, "shift time is up");
  assert.equal(state?.scans.length, 13);
});

test("nextWork never re-runs a finished chore and spots a checkpoint", () => {
  const state = newShift(START, 1);
  state.queue = [item("a"), item("b")];
  state.outcomes = [outcome({ choreId: "a", attempt: 1 } as ChoreInput, "merged")];
  assert.deepEqual(nextWork(state, (id) => id === "b"), { item: state.queue[1], resumeFrom: true });
});

test("retryItem only retries gate and check failures, up to maxAttempts", () => {
  const failed = outcome({ choreId: "a", attempt: 1 } as ChoreInput, "gate_failed");
  assert.equal(retryItem(failed, item("a"), 2)?.attempt, 2);
  assert.match(retryItem(failed, item("a"), 2)?.priorFailure ?? "", /quality gate failed/);
  assert.equal(retryItem(failed, item("a", 2), 2), undefined);
  assert.equal(retryItem(outcome({ choreId: "a", attempt: 1 } as ChoreInput, "review_rejected"), item("a"), 2), undefined);
});

test("mergeScan dedupes by id and keeps skipped decisions", () => {
  const state = newShift(START, 1);
  const chores = [sampleChore({ id: "a" }), sampleChore({ id: "b" })];
  const triage: TriageResult = {
    decisions: [
      { id: "a", decision: "fix", risk: "low", reason: "" },
      { id: "b", decision: "skip", risk: "high", reason: "api change" },
    ],
    order: ["a"],
    fallback: false,
  };
  mergeScan(state, chores, triage);
  mergeScan(state, chores, triage);
  assert.deepEqual(state.queue.map((q) => q.choreId), ["a"]);
  assert.deepEqual(state.known, ["a", "b"]);
  assert.equal(state.skipped.length, 1);
});

test("mergeScan stops queueing dependency chores at maxDependencyChores, counting earlier ones", () => {
  const state = newShift(START, 1);
  const deps = ["a", "b", "c"].map((n) => sampleDependency({ id: `dep-${n}-2.0.0`, name: n }));
  const sonar = sampleChore({ id: "sq-x" });
  state.outcomes = [{ ...outcome({ choreId: "dep-old-1.0.0", attempt: 1 } as ChoreInput, "merged"), kind: "dependency" }];
  const ids = [...deps.map((d) => d.id), sonar.id];
  const triage: TriageResult = { decisions: ids.map((id) => ({ id, decision: "fix", risk: "low", reason: "" })), order: ids, fallback: false };
  mergeScan(state, [...deps, sonar], triage, 2);
  assert.deepEqual(state.queue.map((q) => q.choreId), ["dep-a-2.0.0", "sq-x"]);
  assert.deepEqual(state.skipped.map((s) => [s.id, s.reason]), [
    ["dep-b-2.0.0", "over the limit of 2 dependency chores"],
    ["dep-c-2.0.0", "over the limit of 2 dependency chores"],
  ]);
  assert.ok(state.known.includes("dep-c-2.0.0"));
});

test("shouldStop at the end time or maxChores", () => {
  const state = newShift(START, 1);
  assert.equal(shouldStop(state, START, 5), undefined);
  assert.equal(shouldStop(state, new Date(START.getTime() + 3_600_000), 5), "shift time is up");
  state.outcomes = [outcome({ choreId: "a", attempt: 1 } as ChoreInput, "merged")];
  assert.equal(shouldStop(state, START, 1), "reached 1 chores");
});

test("resume logs where it picked up and resumes the chore from its checkpoint", async () => {
  const h = await harness(["merged"]);
  const state = newShift(START, 6.5);
  state.queue = [item("sq-x")];
  state.known = ["sq-x"];
  state.scans = [{ at: START.toISOString(), open: 1, added: 1, fallback: false }];
  await saveShift(h.cfg.stateDir, state);
  const cp = { id: "c", phase: "after_superstep", superstep: 1, createdAt: "", completedNodeIds: ["input", "prepare"], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["fix"], state: {} };
  await writeJsonAtomic(join(choreWorkDir(h.cfg.stateDir, "sq-x", 1), "checkpoint.json"), cp);
  const lastBeat = new Date(START.getTime() - 125_000).toISOString();
  await writeFile(join(h.cfg.stateDir, "heartbeat"), `${lastBeat}\n`);
  assert.equal(await resumeShift(h.env), 0);
  assert.ok(h.lines.includes("system: process restarted after 2m05s down, picked up again at chore sq-x (step fix, 3 of 9); finished steps are not repeated"));
  assert.deepEqual(h.runs[0]?.options.checkpoint, cp);
  const after = await loadShift(h.cfg.stateDir);
  assert.deepEqual(after?.restarts.map((r) => [r.choreId, r.step, r.downMs, r.lastHeartbeatAt]), [["sq-x", "fix", 125_000, lastBeat]]);
  assert.equal(after?.outcomes.length, 1);
});

test("run starts a shift when none is unfinished and resumes one that is", async () => {
  const fresh = await harness(["merged"], ["lib/a.js"]);
  assert.equal(await runShift(fresh.env), 0);
  assert.ok(fresh.lines.some((l) => l.includes("started, ends at")));
  const again = await harness(["merged"], ["lib/a.js"]);
  const state = newShift(START, 6.5);
  state.queue = [item("sq-x")];
  state.known = ["sq-x"];
  state.scans = [{ at: START.toISOString(), open: 1, added: 1, fallback: false }];
  await saveShift(again.cfg.stateDir, state);
  assert.equal(await runShift(again.env), 0);
  assert.ok(again.lines.some((l) => l.startsWith("system: process restarted after an unknown time down")));
  assert.equal((await loadShift(again.cfg.stateDir))?.shiftId, state.shiftId);
  assert.equal(await runShift(again.env), 0, "a finished shift is followed by a new one");
});

test("resume refuses when there is no unfinished shift", async () => {
  const h = await harness([]);
  assert.equal(await resumeShift(h.env), 1);
});

test("SIGTERM during a chore saves state without an outcome so resume can continue", async () => {
  const h = await harness(["merged"], ["lib/a.js"], (x) => x.controller.abort());
  assert.equal(await startShift(h.env), 0);
  const state = await loadShift(h.cfg.stateDir);
  assert.equal(state?.finished, false);
  assert.equal(state?.outcomes.length, 0);
  assert.equal(state?.queue.length, 1);
  assert.equal(h.reports.length, 0);
  assert.ok(h.lines.some((l) => l.includes("stopping on signal")));
});
