import { join } from "node:path";
import { runTestCommand } from "./checks.ts";
import type { Config } from "./config.ts";
import type { Git } from "./git.ts";
import type { InstallResult } from "./install.ts";
import { maskSecrets } from "./log.ts";
import type { ProcRunner } from "./proc.ts";

export type BaselineStatus = "passed" | "failed" | "timed_out" | "error";

/** The base branch test run at shift start, in a worktree under the state dir like every chore. */
export interface BaselineResult {
  at: string;
  status: BaselineStatus;
  testSummary: string;
  /** Why the baseline is not green. Absent when it passed. */
  reason?: string;
  testTail: string;
}

export interface BaselineDeps {
  git: Pick<Git, "addBaseWorktree" | "removeWorktree">;
  install: (worktree: string, workDir: string) => Promise<InstallResult>;
  cfg: Config;
  now: () => Date;
  run?: ProcRunner;
}

export const BASELINE_WORKTREE = "baseline";

type BaselineFacts = Omit<BaselineResult, "at">;

async function testBase(deps: BaselineDeps, worktree: string): Promise<BaselineFacts> {
  const install = await deps.install(worktree, join(deps.cfg.stateDir, BASELINE_WORKTREE));
  if (!install.ok) return { status: "failed", testSummary: "not run", reason: install.summary, testTail: install.tail };
  const tests = await runTestCommand(deps.cfg.target.test, worktree, deps.run);
  if (tests.passed) return { status: "passed", testSummary: tests.summary, testTail: tests.tail };
  return { status: tests.timedOut ? "timed_out" : "failed", testSummary: tests.summary, reason: tests.summary, testTail: tests.tail };
}

/** Installs and runs the configured tests on the base branch, then removes the worktree. Never throws. */
export async function runBaseline(deps: BaselineDeps): Promise<BaselineResult> {
  let facts: BaselineFacts;
  try {
    const worktree = await deps.git.addBaseWorktree(BASELINE_WORKTREE);
    try {
      facts = await testBase(deps, worktree);
    } finally {
      // A leftover worktree only costs disk space; the next baseline removes it before adding its own.
      await deps.git.removeWorktree(worktree).catch(() => undefined);
    }
  } catch (error) {
    facts = { status: "error", testSummary: "not run", reason: `baseline could not run: ${maskSecrets((error as Error).message)}`, testTail: "" };
  }
  return { at: deps.now().toISOString(), ...facts };
}
