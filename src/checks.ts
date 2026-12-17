import type { Config } from "./config.ts";
import type { NumstatRow } from "./git.ts";
import { runProcess, runShell, tail, type ProcResult, type ProcRunner } from "./proc.ts";

export interface CheckResult {
  passed: boolean;
  reasons: string[];
  testSummary: string;
  lintSummary: string;
  files: string[];
  added: number;
  removed: number;
  testTail: string;
  lintTail: string;
}

const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb"]);
const COMMAND_TIMEOUT_MS = 20 * 60_000;

function baseName(file: string): string {
  return file.slice(file.lastIndexOf("/") + 1);
}

export function isLockfile(file: string): boolean {
  return LOCKFILES.has(baseName(file));
}

export function isTestFile(file: string): boolean {
  return /(^|\/)(test|tests|__tests__)\//.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

function fileReason(row: NumstatRow, allowed: ReadonlySet<string>): string | undefined {
  if (isLockfile(row.file)) return `lockfile changed: ${row.file}`;
  if (row.status === "D" && isTestFile(row.file)) return `test file deleted: ${row.file}`;
  if (!allowed.has(row.file) && !isTestFile(row.file)) return `file outside the chore changed: ${row.file}`;
  return undefined;
}

/** Returns the reasons a diff breaks the guard rules; an empty list means it passes. */
export function guardDiff(rows: readonly NumstatRow[], choreFiles: readonly string[], maxLines: number): string[] {
  if (rows.length === 0) return ["no file changed"];
  const allowed = new Set(choreFiles);
  const reasons = rows.map((row) => fileReason(row, allowed)).filter((r): r is string => r !== undefined);
  const total = rows.reduce((sum, row) => sum + row.added + row.removed, 0);
  if (total > maxLines) reasons.push(`${total} changed lines is over the limit of ${maxLines}`);
  return reasons;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function lintCommand(template: string, files: readonly string[]): string {
  return template.replace("{files}", files.map(shellQuote).join(" "));
}

function isLintable(row: NumstatRow): boolean {
  return row.status !== "D" && /\.[cm]?[jt]sx?$/.test(row.file);
}

function toolMissing(result: ProcResult): boolean {
  return result.code === 127 || /command not found|could not determine executable|not found: eslint/i.test(result.stderr);
}

/** Reads counts from common test runner summaries (node:test, mocha, jest), else reports the exit code. */
export function summarizeTests(result: ProcResult): string {
  const out = `${result.stdout}\n${result.stderr}`;
  const passing = /(\d+) passing/.exec(out)?.[1] ?? /# pass (\d+)/.exec(out)?.[1] ?? /Tests:.*?(\d+) passed/.exec(out)?.[1];
  const failing = /(\d+) failing/.exec(out)?.[1] ?? /# fail (\d+)/.exec(out)?.[1] ?? /Tests:.*?(\d+) failed/.exec(out)?.[1];
  const verdict = result.timedOut ? "tests timed out" : result.code === 0 ? "tests passed" : `tests failed (exit ${result.code})`;
  if (passing === undefined) return verdict;
  return `${verdict}: ${passing} passing${failing === undefined ? "" : `, ${failing} failing`}`;
}

export interface RunChecksInput {
  worktree: string;
  rows: readonly NumstatRow[];
  choreFiles: readonly string[];
  cfg: Config;
  run?: ProcRunner;
}

function emptyResult(rows: readonly NumstatRow[], reasons: string[]): CheckResult {
  return {
    passed: reasons.length === 0,
    reasons,
    testSummary: "not run",
    lintSummary: "not run",
    files: rows.map((r) => r.file),
    added: rows.reduce((s, r) => s + r.added, 0),
    removed: rows.reduce((s, r) => s + r.removed, 0),
    testTail: "",
    lintTail: "",
  };
}

async function runLint(input: RunChecksInput, run: ProcRunner, result: CheckResult): Promise<void> {
  const files = input.rows.filter(isLintable).map((r) => r.file);
  if (files.length === 0) {
    result.lintSummary = "lint skipped: no lintable files";
    return;
  }
  const lint = await runShell(run, lintCommand(input.cfg.target.lint, files), { cwd: input.worktree, timeoutMs: COMMAND_TIMEOUT_MS });
  result.lintTail = tail(`${lint.stdout}\n${lint.stderr}`);
  if (toolMissing(lint)) {
    result.lintSummary = "lint skipped: linter not available";
  } else if (lint.code === 0) {
    result.lintSummary = `lint passed on ${files.length} file(s)`;
  } else {
    result.lintSummary = `lint failed (exit ${lint.code})`;
    result.reasons.push("lint failed");
  }
}

export async function runChecks(input: RunChecksInput): Promise<CheckResult> {
  const run = input.run ?? runProcess;
  const result = emptyResult(input.rows, guardDiff(input.rows, input.choreFiles, input.cfg.shift.maxChangedLines));
  if (result.reasons.length > 0) return result;
  const options = { cwd: input.worktree, timeoutMs: COMMAND_TIMEOUT_MS };
  const install = await runShell(run, input.cfg.target.install, options);
  if (install.code !== 0) {
    result.reasons.push(`install failed (exit ${install.code})`);
    result.testTail = tail(`${install.stdout}\n${install.stderr}`);
    result.passed = false;
    return result;
  }
  await runLint(input, run, result);
  const tests = await runShell(run, input.cfg.target.test, options);
  result.testSummary = summarizeTests(tests);
  result.testTail = tail(`${tests.stdout}\n${tests.stderr}`);
  if (tests.code !== 0 || tests.timedOut) result.reasons.push(result.testSummary);
  result.passed = result.reasons.length === 0;
  return result;
}
