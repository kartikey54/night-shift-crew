import type { Chore } from "./chores.ts";
import type { Config } from "./config.ts";
import type { NumstatRow } from "./git.ts";
import type { InstallResult } from "./install.ts";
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

type RowRule = (row: NumstatRow) => string | undefined;

const DEPENDENCY_DIRS = ["lib/", "test/", "examples/"];

function sharedReason(row: NumstatRow): string | undefined {
  if (isLockfile(row.file)) return `lockfile changed: ${row.file}`;
  if (row.status === "D" && isTestFile(row.file)) return `test file deleted: ${row.file}`;
  return undefined;
}

function applyGuard(rows: readonly NumstatRow[], rule: RowRule, maxLines: number): string[] {
  if (rows.length === 0) return ["no file changed"];
  const reasons = rows.map((row) => sharedReason(row) ?? rule(row)).filter((r): r is string => r !== undefined);
  const total = rows.reduce((sum, row) => sum + row.added + row.removed, 0);
  if (total > maxLines) reasons.push(`${total} changed lines is over the limit of ${maxLines}`);
  return reasons;
}

/** Guard rules for a Sonar chore; an empty list means the diff passes. */
export function guardDiff(rows: readonly NumstatRow[], choreFiles: readonly string[], maxLines: number): string[] {
  const allowed = new Set(choreFiles);
  return applyGuard(rows, (row) => (allowed.has(row.file) || isTestFile(row.file) ? undefined : `file outside the chore changed: ${row.file}`), maxLines);
}

/** Guard rules for a dependency chore: package.json must change, other files only under lib/, test/ and examples/. */
export function guardDependencyDiff(rows: readonly NumstatRow[], maxLines: number): string[] {
  const allowed: RowRule = (row) =>
    row.file === "package.json" || DEPENDENCY_DIRS.some((dir) => row.file.startsWith(dir)) ? undefined : `file outside package.json, lib/, test/ and examples/ changed: ${row.file}`;
  const reasons = applyGuard(rows, allowed, maxLines);
  if (rows.length > 0 && !rows.some((row) => row.file === "package.json")) reasons.unshift("package.json did not change");
  return reasons;
}

export function guardChore(chore: Chore, rows: readonly NumstatRow[], maxLines: number): string[] {
  return chore.kind === "dependency" ? guardDependencyDiff(rows, maxLines) : guardDiff(rows, [chore.file], maxLines);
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

const JEST_PREFIX = "Tests:";
const LINE_BREAK = /[\n\r\u2028\u2029]/;

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9";
}

/** The digits right before the first `word` that has digits in front of it. Linear, unlike `/(\d+)word/`. */
function digitsBefore(text: string, word: string): string | undefined {
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    let start = at;
    while (isDigit(text[start - 1])) start--;
    if (start < at) return text.slice(start, at);
  }
  return undefined;
}

/** The count before `word` on a jest "Tests:" line, like `/Tests:.*?(\d+)word/` without backtracking. */
function jestCount(text: string, word: string): string | undefined {
  let at = text.indexOf(JEST_PREFIX);
  while (at !== -1) {
    const from = at + JEST_PREFIX.length;
    const lineLength = text.slice(from).search(LINE_BREAK);
    const to = lineLength === -1 ? text.length : from + lineLength;
    const count = digitsBefore(text.slice(from, to), word);
    if (count !== undefined) return count;
    at = text.indexOf(JEST_PREFIX, to);
  }
  return undefined;
}

/** Reads counts from common test runner summaries (node:test, mocha, jest), else reports the exit code. */
export function summarizeTests(result: ProcResult): string {
  const out = `${result.stdout}\n${result.stderr}`;
  const passing = digitsBefore(out, " passing") ?? /# pass (\d+)/.exec(out)?.[1] ?? jestCount(out, " passed");
  const failing = digitsBefore(out, " failing") ?? /# fail (\d+)/.exec(out)?.[1] ?? jestCount(out, " failed");
  const verdict = result.timedOut ? "tests timed out" : result.code === 0 ? "tests passed" : `tests failed (exit ${result.code})`;
  if (passing === undefined) return verdict;
  return `${verdict}: ${passing} passing${failing === undefined ? "" : `, ${failing} failing`}`;
}

export interface TestRun {
  passed: boolean;
  timedOut: boolean;
  summary: string;
  tail: string;
}

/** Runs the configured test command the way the checker always does, with the same timeout. */
export async function runTestCommand(command: string, cwd: string, run: ProcRunner = runProcess): Promise<TestRun> {
  const tests = await runShell(run, command, { cwd, timeoutMs: COMMAND_TIMEOUT_MS });
  return { passed: tests.code === 0 && !tests.timedOut, timedOut: tests.timedOut, summary: summarizeTests(tests), tail: tail(`${tests.stdout}\n${tests.stderr}`) };
}

export interface RunChecksInput {
  worktree: string;
  rows: readonly NumstatRow[];
  chore: Chore;
  cfg: Config;
  /** Reinstalls dependencies after a dependency chore changed package.json. Not used for Sonar chores. */
  reinstall?: () => Promise<InstallResult>;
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
  const result = emptyResult(input.rows, guardChore(input.chore, input.rows, input.cfg.shift.maxChangedLines));
  if (result.reasons.length > 0) return result;
  if (input.chore.kind === "dependency" && input.reinstall !== undefined) {
    const install = await input.reinstall();
    if (!install.ok) {
      result.reasons.push(install.summary);
      result.testTail = install.tail;
      result.passed = false;
      return result;
    }
  }
  await runLint(input, run, result);
  const tests = await runTestCommand(input.cfg.target.test, input.worktree, run);
  result.testSummary = tests.summary;
  result.testTail = tests.tail;
  if (!tests.passed) result.reasons.push(tests.summary);
  result.passed = result.reasons.length === 0;
  return result;
}
