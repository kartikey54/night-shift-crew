import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderRegistry } from "@future-agi/omega-core";
import { scriptedModel, type ScriptedModel } from "@future-agi/omega-core/testing";
import { reviewerSpec, skipAwareProvider } from "../../src/agents.ts";
import type { CheckResult } from "../../src/checks.ts";
import type { ChoreDeps } from "../../src/chore-workflow.ts";
import type { Git } from "../../src/git.ts";
import type { GitHub, PullRequest } from "../../src/github.ts";
import type { RunLog } from "../../src/log.ts";
import type { GateStatus, SonarClient, SonarIssue } from "../../src/sonar.ts";
import type { TirionResult, TirionWorker } from "../../src/tirion.ts";
import { sampleConfig } from "./fixtures.ts";

export const REVIEWER_MODEL = "scripted:reviewer";

export interface FakeOptions {
  checksPass?: boolean;
  gate?: GateStatus;
  prIssues?: SonarIssue[];
  tirionStatus?: TirionResult["status"];
  installOk?: boolean;
  stateDir?: string;
  fix?: () => Promise<void>;
}

export interface FakeWorld {
  deps: ChoreDeps;
  counts: Record<string, number>;
  lines: string[];
  labels: string[];
  /** The branches passed to each closeSuperseded call. */
  superseded: string[][];
}

export function memoryLog(lines: string[]): RunLog {
  return { line: async (role, message) => void lines.push(`${role}: ${message}`) };
}

export function tirionResult(status: TirionResult["status"] = "succeeded"): TirionResult {
  return { status, exitCode: status === "succeeded" ? 0 : 1, durationMs: 192_000, streamPath: "/x", finalText: "done", toolCalls: 3, inputTokens: 100, outputTokens: 10, costUsd: 0.41, evidence: [] };
}

export function passingChecks(passed = true): CheckResult {
  return { passed, reasons: passed ? [] : ["tests failed (exit 1)"], testSummary: passed ? "tests passed" : "tests failed (exit 1)", lintSummary: "lint passed", files: ["lib/router/index.js"], added: 2, removed: 2, testTail: passed ? "" : "AssertionError: expected 1", lintTail: "" };
}

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function fakeGit(counts: Record<string, number>): Git {
  return {
    ensureWorktree: async (id, attempt) => (bump(counts, "worktree"), { path: `/wt/${id}-a${attempt}`, branch: `nightshift/${id}-a${attempt}` }),
    addBaseWorktree: async (name) => (bump(counts, "baseWorktree"), `/wt/${name}`),
    removeWorktree: async () => bump(counts, "removeWorktree"),
    diffNumstat: async () => [{ file: "lib/router/index.js", added: 2, removed: 2, status: "M" }],
    diffText: async () => "-var x = 1\n+const x = 1",
    commitAll: async () => (bump(counts, "commit"), "sha1"),
    headSha: async () => "sha1",
    remoteSha: async () => undefined,
    push: async () => bump(counts, "push"),
    pullBase: async () => bump(counts, "pull"),
    fileExists: () => true,
  };
}

function fakeGitHub(counts: Record<string, number>, labels: string[], superseded: string[][]): GitHub {
  const pr: PullRequest = { number: 12, url: "https://github.com/kartikey54/nightshift-express/pull/12", state: "OPEN", headRefName: "b" };
  return {
    repo: "kartikey54/nightshift-express",
    findPr: async () => pr,
    ensurePr: async () => (bump(counts, "pr"), pr),
    label: async (n, label) => void labels.push(`#${n} ${label}`),
    squashMerge: async () => (bump(counts, "merge"), "merged"),
    prState: async () => pr,
    closeSuperseded: async (branches) => (superseded.push([...branches]), [11]),
  };
}

function fakeSonar(o: FakeOptions): SonarClient {
  return {
    openIssues: async () => [],
    prIssues: async () => o.prIssues ?? [],
    ruleName: async (k) => k,
    gate: async () => o.gate ?? "OK",
    gateReport: async () => ({ status: o.gate ?? "OK", failing: [] }),
    newDuplications: async () => [],
  };
}

function fakeTirion(o: FakeOptions, counts: Record<string, number>): TirionWorker {
  return {
    fix: async () => {
      bump(counts, "fix");
      if (o.fix) await o.fix();
      return tirionResult(o.tirionStatus);
    },
  };
}

export function fakeWorld(o: FakeOptions = {}): FakeWorld {
  const counts: Record<string, number> = {};
  const lines: string[] = [];
  const labels: string[] = [];
  const superseded: string[][] = [];
  const stateDir = o.stateDir ?? mkdtempSync(join(tmpdir(), "ns-world-"));
  const cfg = { ...sampleConfig(), stateDir, runsDir: join(stateDir, "runs") };
  const deps: ChoreDeps = {
    git: fakeGit(counts),
    github: fakeGitHub(counts, labels, superseded),
    sonar: fakeSonar(o),
    tirion: fakeTirion(o, counts),
    checks: async () => (bump(counts, "checks"), passingChecks(o.checksPass ?? true)),
    install: async () => (bump(counts, "install"), { ran: true, ok: o.installOk ?? true, summary: o.installOk === false ? "install failed (exit 1)" : "install finished", tail: "npm ERR! boom" }),
    cfg,
    log: memoryLog(lines),
    now: () => new Date("2026-12-17T02:00:00Z"),
    gateWait: { sleep: async () => undefined, firstDelayMs: 1 },
  };
  return { deps, counts, lines, labels, superseded };
}

export function reviewerModel(reply: string): ScriptedModel {
  return scriptedModel({ id: REVIEWER_MODEL, turns: [reply, reply, reply] });
}

export function reviewerSetup(model: ScriptedModel): { providers: ProviderRegistry; reviewer: ReturnType<typeof reviewerSpec> } {
  return { providers: new ProviderRegistry().register(skipAwareProvider(model)), reviewer: reviewerSpec(REVIEWER_MODEL) };
}
