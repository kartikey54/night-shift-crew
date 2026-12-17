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
  /** Set when the first test run failed and the checker ran the tests again. */
  rerun?: TestRerun;
}

export interface TestRerun {
  /** Reruns done after the first failing run. */
  reruns: number;
  /** The configured `shift.testReruns`. */
  allowed: number;
  passed: boolean;
  firstSummary: string;
  firstTail: string;
  /** Failing test titles from the first run, at most 5. */
  flakyTests: string[];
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

/** Guard rules for a gate chore: only the files its prompt names may change, with no exception for test files. */
export function guardGateDiff(rows: readonly NumstatRow[], files: readonly string[], maxLines: number): string[] {
  const allowed = new Set(files);
  return applyGuard(rows, (row) => (allowed.has(row.file) ? undefined : `file not named in the gate chore changed: ${row.file}`), maxLines);
}

export function guardChore(chore: Chore, rows: readonly NumstatRow[], maxLines: number): string[] {
  if (chore.kind === "dependency") return guardDependencyDiff(rows, maxLines);
  return chore.kind === "gate" ? guardGateDiff(rows, chore.files, maxLines) : guardDiff(rows, [chore.file], maxLines);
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

/** Counts from common test runner summaries (node:test, mocha, jest), like "3 passing, 1 failing". */
function testCounts(out: string): string | undefined {
  const passing = digitsBefore(out, " passing") ?? /# pass (\d+)/.exec(out)?.[1] ?? jestCount(out, " passed");
  const failing = digitsBefore(out, " failing") ?? /# fail (\d+)/.exec(out)?.[1] ?? jestCount(out, " failed");
  if (passing === undefined) return undefined;
  return `${passing} passing${failing === undefined ? "" : `, ${failing} failing`}`;
}

/** Reads counts from common test runner summaries (node:test, mocha, jest), else reports the exit code. */
export function summarizeTests(result: ProcResult): string {
  const counts = testCounts(`${result.stdout}\n${result.stderr}`);
  const verdict = result.timedOut ? "tests timed out" : result.code === 0 ? "tests passed" : `tests failed (exit ${result.code})`;
  return counts === undefined ? verdict : `${verdict}: ${counts}`;
}

const MAX_FAILING_TITLES = 5;
const MOCHA_FAILURE = /^\s*(\d+)\) (\S.*)$/;

/** Failing test titles from mocha "  1) title" lines, the first line per number, at most 5. */
export function failingTests(output: string): string[] {
  const titles = new Map<string, string>();
  for (const line of output.split(LINE_BREAK)) {
    const match = MOCHA_FAILURE.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined && !titles.has(match[1])) titles.set(match[1], match[2].trim());
  }
  return [...titles.values()].slice(0, MAX_FAILING_TITLES);
}

export interface TestRun {
  passed: boolean;
  timedOut: boolean;
  summary: string;
  /** Counts like "3 passing, 1 failing" when the runner printed them. */
  counts?: string;
  /** Failing test titles when the runner printed them, at most 5. */
  failures: string[];
  tail: string;
}

/** Runs the configured test command the way the checker always does, with the same timeout. */
export async function runTestCommand(command: string, cwd: string, run: ProcRunner = runProcess): Promise<TestRun> {
  const tests = await runShell(run, command, { cwd, timeoutMs: COMMAND_TIMEOUT_MS });
  const out = `${tests.stdout}\n${tests.stderr}`;
  const counts = testCounts(out);
  const passed = tests.code === 0 && !tests.timedOut;
  return { passed, timedOut: tests.timedOut, summary: summarizeTests(tests), ...(counts === undefined ? {} : { counts }), failures: passed ? [] : failingTests(out), tail: tail(out) };
}

export interface TestOutcome {
  tests: TestRun;
  rerun?: TestRerun;
}

function rerunSummary(first: TestRun, rerun: TestRerun): string {
  return `tests passed on rerun ${rerun.reruns} of ${rerun.allowed} (first run: ${first.counts ?? first.summary})`;
}

/** Runs the tests, and after a failure that is not a timeout runs them again up to `reruns` times. */
export async function runTestsWithReruns(command: string, cwd: string, reruns: number, run: ProcRunner): Promise<TestOutcome> {
  const first = await runTestCommand(command, cwd, run);
  if (first.passed || first.timedOut || reruns === 0) return { tests: first };
  let tests = first;
  let done = 0;
  while (!tests.passed && !tests.timedOut && done < reruns) {
    done++;
    tests = await runTestCommand(command, cwd, run);
  }
  const rerun: TestRerun = { reruns: done, allowed: reruns, passed: tests.passed, firstSummary: first.summary, firstTail: first.tail, flakyTests: first.failures };
  return { tests: tests.passed ? { ...tests, summary: rerunSummary(first, rerun) } : tests, rerun };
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
  const { tests, rerun } = await runTestsWithReruns(input.cfg.target.test, input.worktree, input.cfg.shift.testReruns, run);
  if (rerun !== undefined) result.rerun = rerun;
  result.testSummary = tests.summary;
  result.testTail = tests.tail;
  if (!tests.passed) result.reasons.push(tests.summary);
  result.passed = result.reasons.length === 0;
  return result;
}
