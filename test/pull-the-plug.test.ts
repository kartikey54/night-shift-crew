import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { choreWorkDir, createCheckpointSaver, createChoreMachine } from "../src/chore-workflow.ts";
import { fakeWorld, reviewerModel, reviewerSetup } from "./helpers/fake-deps.ts";
import { countPrepare, plugInput } from "./helpers/plug.ts";

const child = new URL("./fixtures/plug-child.ts", import.meta.url).pathname;

function readCheckpoint(path: string): AgentWorkflowCheckpoint | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as AgentWorkflowCheckpoint;
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("pull the plug: SIGKILL during fix, resume in-process, prepare runs once", { timeout: 60_000 }, async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "ns-plug-"));
  const input = plugInput();
  const dir = choreWorkDir(stateDir, input.choreId, input.attempt);
  const cpPath = join(dir, "checkpoint.json");
  const proc = spawn(process.execPath, [child, stateDir], { stdio: ["ignore", "ignore", "inherit"] });
  const exited = new Promise<NodeJS.Signals | null>((resolve) => proc.on("exit", (_code, signal) => resolve(signal)));

  const checkpoint = await waitFor(() => {
    const cp = readCheckpoint(cpPath);
    return cp?.completedNodeIds.includes("prepare") ? cp : undefined;
  }, 30_000);
  proc.kill("SIGKILL");
  assert.equal(await exited, "SIGKILL");
  assert.deepEqual(checkpoint.nextNodeIds, ["fix"]);

  const world = fakeWorld({ stateDir });
  countPrepare(world, join(stateDir, "prepare-runs"), appendFileSync);
  const machine = createChoreMachine({ deps: world.deps, ...reviewerSetup(reviewerModel('{"approve":true,"risk":"low","summary":"ok","concerns":[]}')) });
  const saved = readCheckpoint(cpPath);
  assert.ok(saved);
  const outcome = await machine.run(input, { checkpoint: saved, onEvent: createCheckpointSaver(dir) });

  const prepareRuns = readFileSync(join(stateDir, "prepare-runs"), "utf8").trim().split("\n");
  assert.equal(prepareRuns.length, 1, "prepare ran again after the restart");
  assert.equal(world.counts.worktree, undefined);
  assert.equal(world.counts.fix, 1);
  assert.equal(outcome?.status, "merged");
  assert.equal(outcome?.startedAt, "2026-12-17T02:00:00.000Z");
});
