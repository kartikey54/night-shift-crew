import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  agentStep,
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  OmegaRuntime,
  outputStep,
  tool,
  toolStep,
  ToolRegistry,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEventHandler,
  type JsonObject,
  type ProviderRegistry,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { isTestOrExample, parseReview, REVIEW_SKIP, reviewPrompt, riskAtMost, type ReviewVerdict, type Risk } from "./agents.ts";
import type { CheckResult, RunChecksInput, TestRerun } from "./checks.ts";
import type { Config } from "./config.ts";
import { branchName, type Git } from "./git.ts";
import type { GitHub } from "./github.ts";
import type { InstallResult } from "./install.ts";
import { formatDuration, maskSecrets, type RunLog } from "./log.ts";
import { choreTitle, choreWhat, conditionText, gateDetails, plural, type Chore, type ChoreKind } from "./chores.ts";
import { waitForGate, type GateStatus, type SonarClient, type SonarIssue, type WaitOptions } from "./sonar.ts";
import { appendJsonLine, writeJsonAtomic } from "./store.ts";
import type { TirionResult, TirionWorker } from "./tirion.ts";
import type { PauseForRateLimit } from "./rate-limit.ts";

export type ChoreStatus = "merged" | "needs_human" | "rejected_checks" | "gate_failed" | "review_rejected" | "error";
export type GateResult = GateStatus | "TIMEOUT";

export interface ChoreInput {
  choreId: string;
  attempt: number;
  chore: Chore;
  triageRisk: Risk;
  priorFailure?: string;
}

export interface PrRef {
  number: number;
  url: string;
}

export interface ChoreOutcome {
  choreId: string;
  attempt: number;
  kind: ChoreKind;
  what: string;
  source?: string;
  rule?: string;
  file?: string;
  issues?: number;
  status: ChoreStatus;
  why: string;
  pr?: PrRef;
  gate?: GateResult;
  checks: CheckResult | null;
  review?: ReviewVerdict;
  tirion: TirionResult | null;
  newIssues?: SonarIssue[];
  error?: string;
  startedAt: string;
  finishedAt: string;
}

export interface ChoreDeps {
  git: Git;
  github: GitHub;
  sonar: SonarClient;
  tirion: TirionWorker;
  checks: (input: RunChecksInput) => Promise<CheckResult>;
  install: (worktree: string, workDir: string) => Promise<InstallResult>;
  cfg: Config;
  log: RunLog;
  now: () => Date;
  gateWait?: Pick<WaitOptions, "sleep" | "now" | "firstDelayMs">;
  pause?: PauseForRateLimit;
  signal?: AbortSignal;
}

export const STEP_IDS = ["input", "prepare", "fix", "check", "publish", "gate", "review", "merge", "final"] as const;
export const NEEDS_HUMAN_LABEL = "needs-human";

interface Prepared {
  worktree: string;
  branch: string;
  workDir: string;
  startedAt: string;
}

interface Skipped {
  skipped: true;
  reason: string;
}

interface Published {
  pr: PrRef;
  sha: string;
}

interface Gated {
  gate: GateResult;
  newIssues: SonarIssue[];
  reviewPrompt: string;
  skipped?: true;
  reason?: string;
}

interface StepArgs {
  input: ChoreInput;
  prepare: Prepared;
  fix: TirionResult;
  check: CheckResult;
  publish: Published | Skipped;
  gate: Gated;
  review: string;
}

function isSkipped(value: unknown): value is Skipped {
  return typeof value === "object" && value !== null && (value as Skipped).skipped === true;
}

function toJson(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

export function choreWorkDir(stateDir: string, choreId: string, attempt: number): string {
  return join(stateDir, "chores", choreId, `a${attempt}`);
}

function prIntro(chore: Chore): string {
  if (chore.kind === "dependency") {
    return `Night Shift upgraded \`${chore.name}\` (${chore.section}) from ${chore.current} to ${chore.latest}, a ${chore.bump} bump.`;
  }
  if (chore.kind === "gate") {
    return `Night Shift worked on the SonarQube quality gate on \`${chore.branch}\`, which failed on ${conditionText(chore.condition)}.\n\n### Details\n${gateDetails(chore).join("\n")}`;
  }
  const issues = chore.issues.map((i) => `- \`${i.file}:${i.line ?? "?"}\` ${i.message} (${i.key})`).join("\n");
  return `Night Shift fixed ${plural(chore.issues.length, "SonarQube issue")} for rule \`${chore.rule}\` (${chore.ruleName}).\n\n### Issues\n${issues}`;
}

function tirionNoteSection(note: string): string {
  const quoted = maskSecrets(note.trim()).split("\n").map((line) => `> ${line}`.trimEnd()).join("\n");
  return `### Tirion's note\nTirion reported its own work incomplete. The crew's checks passed. Its final note:\n\n${quoted}`;
}

/** Names the tests that failed on the first run and passed on a rerun, so a human sees them. */
function flakyLine(check: CheckResult): string {
  const flaky = check.rerun?.passed === true ? check.rerun.flakyTests : [];
  return flaky.length === 0 ? "" : `\n- flaky tests (failed on the first run, passed on rerun): ${flaky.map((t) => `\`${t}\``).join(", ")}`;
}

/** `tirionNote` is set when Tirion reported incomplete and the crew's checks decided. */
export function prBody(chore: Chore, check: CheckResult, tirionNote?: string): string {
  return [
    prIntro(chore),
    `### Checks\n- ${check.testSummary}${flakyLine(check)}\n- ${check.lintSummary}\n- ${check.files.length} file(s), +${check.added} -${check.removed}`,
    ...(tirionNote === undefined ? [] : [tirionNoteSection(tirionNote)]),
    `The change was made by Tirion and checked by the Night Shift crew.`,
  ].join("\n\n");
}

export interface MergeFacts {
  checksPassed: boolean;
  gate?: GateResult;
  review?: ReviewVerdict;
  triageRisk: Risk;
  autoMergeRisk: Risk;
  /** The chore's file plus every changed file. */
  files: readonly string[];
}

export interface MergeVerdict {
  merge: boolean;
  status: ChoreStatus;
  why: string;
}

/**
 * The risk the merge rule uses: the reviewer's, when the reviewer approved, rated it lower than triage did,
 * and every file is under test/ or examples/; otherwise the higher of the two.
 */
export function finalRisk(triageRisk: Risk, review: ReviewVerdict, files: readonly string[]): Risk {
  const testOnly = files.length > 0 && files.every(isTestOrExample);
  if (review.approve && testOnly && riskAtMost(review.risk, triageRisk)) return review.risk;
  return riskAtMost(review.risk, triageRisk) ? triageRisk : review.risk;
}

export function mergeDecision(f: MergeFacts): MergeVerdict {
  if (!f.checksPassed) return { merge: false, status: "rejected_checks", why: "checks failed" };
  if (f.gate === "ERROR") return { merge: false, status: "gate_failed", why: "SonarQube quality gate failed" };
  if (f.gate !== "OK") return { merge: false, status: "needs_human", why: `SonarQube quality gate is ${f.gate ?? "unknown"}` };
  if (f.review === undefined || f.review.skipped === true) return { merge: false, status: "needs_human", why: "no review" };
  if (!f.review.approve) return { merge: false, status: "review_rejected", why: `reviewer did not approve: ${f.review.summary}` };
  const risk = finalRisk(f.triageRisk, f.review, f.files);
  if (!riskAtMost(risk, f.autoMergeRisk)) {
    return { merge: false, status: "needs_human", why: `risk ${risk} (triage ${f.triageRisk}, reviewer ${f.review.risk}) is above ${f.autoMergeRisk}` };
  }
  return { merge: true, status: "merged", why: "checks passed, gate OK, reviewer approved, low risk" };
}

const ANY_OBJECT = { type: "object", additionalProperties: true };

function step<K extends keyof StepArgs>(
  name: string,
  description: string,
  run: (args: Pick<StepArgs, K>) => Promise<unknown>,
): ToolDefinition {
  return tool({
    name: `chore_${name}`,
    description,
    inputSchema: ANY_OBJECT,
    execute: async (input: JsonObject) => toJson(await run(input as unknown as Pick<StepArgs, K>)),
  }) as unknown as ToolDefinition;
}

function prepareStep(deps: ChoreDeps): ToolDefinition {
  return step<"input">("prepare", "Create the git worktree for the chore", async ({ input }) => {
    const wt = await deps.git.ensureWorktree(input.choreId, input.attempt);
    const workDir = choreWorkDir(deps.cfg.stateDir, input.choreId, input.attempt);
    await deps.log.line("system", `${input.choreId}: attempt ${input.attempt} started on ${wt.branch}`, { event: "chore.started", chore: input.choreId });
    const install = await deps.install(wt.path, workDir);
    if (!install.ok) throw new Error(`${install.summary} in the worktree:\n${install.tail}`);
    await deps.log.line("system", `${input.choreId}: ${install.summary}`, { event: "install.finished", chore: input.choreId, data: { ran: install.ran } });
    return { worktree: wt.path, branch: wt.branch, workDir, startedAt: deps.now().toISOString() } satisfies Prepared;
  });
}

function fixStep(deps: ChoreDeps): ToolDefinition {
  return step<"input" | "prepare">("fix", "Run Tirion on the chore", async ({ input, prepare }) => {
    const resume = existsSync(join(prepare.workDir, "tirion.jsonl"));
    const request = { chore: input.chore, attempt: input.attempt, worktree: prepare.worktree, workDir: prepare.workDir, installCommand: deps.cfg.target.install, testCommand: deps.cfg.target.test, resume };
    const fixRequest = input.priorFailure === undefined ? request : { ...request, priorFailure: input.priorFailure };
    let result = await deps.tirion.fix(fixRequest);
    while (result.rateLimitMs !== undefined && deps.pause !== undefined) {
      await deps.pause("fixer", result.rateLimitMs, input.choreId);
      deps.signal?.throwIfAborted();
      result = await deps.tirion.fix({ ...fixRequest, resume: true });
    }
    const message = `${input.choreId}: Tirion ${result.status} in ${formatDuration(result.durationMs)}, ${plural(result.toolCalls, "tool call")}, $${result.costUsd.toFixed(2)}`;
    await deps.log.line("fixer", message, { event: "tirion.finished", chore: input.choreId, data: { status: result.status, sessionId: result.sessionId, resume } });
    return result;
  });
}

function failedCheck(reason: string): CheckResult {
  return { passed: false, reasons: [reason], testSummary: "not run", lintSummary: "not run", files: [], added: 0, removed: 0, testTail: "", lintTail: "" };
}

/** Tirion ended its turn normally but judged its own work incomplete. Not a timeout, cancel or rate limit. */
export function tirionIncomplete(fix: TirionResult): boolean {
  return fix.status === "failed" && fix.outcome === "incomplete" && fix.rateLimitMs === undefined;
}

async function runCheck(deps: ChoreDeps, input: ChoreInput, prepare: Prepared, fix: TirionResult): Promise<CheckResult> {
  const incomplete = tirionIncomplete(fix);
  const failed = failedCheck(`Tirion ${fix.status} (exit ${fix.exitCode})`);
  if (fix.status !== "succeeded" && !incomplete) return failed;
  const rows = await deps.git.diffNumstat(prepare.worktree);
  if (incomplete) {
    if (rows.length === 0) return failed;
    await deps.log.line("checker", `${input.choreId}: Tirion reported incomplete; the crew's own checks decide`, { event: "checks.tirion_incomplete", chore: input.choreId });
  }
  const reinstall = () => deps.install(prepare.worktree, prepare.workDir);
  return deps.checks({ worktree: prepare.worktree, rows, chore: input.chore, cfg: deps.cfg, reinstall });
}

async function logRerun(deps: ChoreDeps, choreId: string, rerun: TestRerun): Promise<void> {
  const outcome = rerun.passed ? `rerun ${rerun.reruns} of ${rerun.allowed} passed` : `all ${rerun.reruns} rerun(s) failed`;
  const flaky = rerun.flakyTests.length === 0 ? "" : `; first run failures: ${rerun.flakyTests.join("; ")}`;
  await deps.log.line("checker", `${choreId}: first run ${rerun.firstSummary}; ${outcome}${flaky}`, {
    event: "checks.rerun",
    chore: choreId,
    data: { reruns: rerun.reruns, passed: rerun.passed, flakyTests: rerun.flakyTests },
  });
}

function checkStep(deps: ChoreDeps): ToolDefinition {
  return step<"input" | "prepare" | "fix">("check", "Guard the diff, lint and run the tests", async ({ input, prepare, fix }) => {
    const result = await runCheck(deps, input, prepare, fix);
    if (result.rerun !== undefined) await logRerun(deps, input.choreId, result.rerun);
    const verdict = result.passed ? `passed: ${result.testSummary}` : `failed: ${result.reasons.join("; ")}`;
    await deps.log.line("checker", `${input.choreId}: checks ${verdict}`, { event: "checks.finished", chore: input.choreId, data: { passed: result.passed } });
    return result;
  });
}

function publishStep(deps: ChoreDeps): ToolDefinition {
  return step<"input" | "prepare" | "fix" | "check">("publish", "Commit, push and open the pull request", async ({ input, prepare, fix, check }) => {
    if (!check.passed) return { skipped: true, reason: "checks failed" } satisfies Skipped;
    const sha = await deps.git.commitAll(prepare.worktree, choreTitle(input.chore));
    if ((await deps.git.remoteSha(prepare.branch)) !== sha) await deps.git.push(prepare.worktree, prepare.branch);
    const pr = await deps.github.ensurePr({ branch: prepare.branch, title: choreTitle(input.chore), body: prBody(input.chore, check, tirionIncomplete(fix) ? fix.finalText : undefined) });
    await deps.log.line("gatekeeper", `${input.choreId}: pull request #${pr.number} ${pr.url}`, { event: "pr.ready", chore: input.choreId, data: { pr: pr.number } });
    return { pr: { number: pr.number, url: pr.url }, sha } satisfies Published;
  });
}

async function gateFor(deps: ChoreDeps, pr: number): Promise<GateResult> {
  return waitForGate(deps.sonar, pr, { timeoutMs: deps.cfg.shift.gateTimeoutMinutes * 60_000, ...deps.gateWait });
}

function gateStep(deps: ChoreDeps): ToolDefinition {
  return step<"input" | "prepare" | "check" | "publish">("gate", "Wait for the SonarQube pull request analysis", async ({ input, prepare, check, publish }) => {
    if (isSkipped(publish)) return { skipped: true, reason: publish.reason, gate: "NONE", newIssues: [], reviewPrompt: REVIEW_SKIP } satisfies Gated;
    const gate = await gateFor(deps, publish.pr.number);
    const newIssues = gate === "ERROR" ? await deps.sonar.prIssues(publish.pr.number) : [];
    await deps.log.line("sonarqube", `${input.choreId}: quality gate on #${publish.pr.number} is ${gate}`, { event: "gate.finished", chore: input.choreId, data: { gate, newIssues: newIssues.length } });
    const prompt = gate === "OK" ? reviewPrompt({ chore: input.chore, diff: await deps.git.diffText(prepare.worktree, 2000), checks: check, gate }) : REVIEW_SKIP;
    return { gate, newIssues, reviewPrompt: prompt } satisfies Gated;
  });
}

type OutcomeBase = Pick<ChoreOutcome, "choreId" | "attempt" | "kind" | "what" | "source" | "rule" | "file" | "issues">;

function sourceOf(chore: Chore): string {
  if (chore.kind === "dependency") return `npm reported ${chore.name} ${chore.current} installed; ${chore.latest} available`;
  if (chore.kind === "gate") return `SonarQube quality gate on ${chore.branch} failed: ${conditionText(chore.condition)}`;
  return `SonarQube flagged ${chore.file}: ${[...new Set(chore.issues.map((issue) => issue.message))].join("; ") || chore.ruleName}`;
}

function outcomeBase(input: ChoreInput): OutcomeBase {
  const { chore } = input;
  const base: OutcomeBase = { choreId: input.choreId, attempt: input.attempt, kind: chore.kind, what: choreWhat(chore), source: sourceOf(chore) };
  return chore.kind === "sonar" ? { ...base, rule: chore.rule, file: chore.file, issues: chore.issues.length } : base;
}

/** After a merge, closes the PRs that earlier attempts of the same chore left open. A failure is logged, not thrown. */
async function closeSuperseded(deps: ChoreDeps, input: ChoreInput, pr: PrRef): Promise<void> {
  if (input.attempt <= 1) return;
  const branches = Array.from({ length: input.attempt - 1 }, (_, i) => branchName(input.choreId, i + 1));
  try {
    const closed = await deps.github.closeSuperseded(branches, pr.number);
    if (closed.length === 0) return;
    await deps.log.line("merger", `${input.choreId}: closed ${closed.map((n) => `#${n}`).join(", ")} as superseded by #${pr.number}`, { event: "pr.superseded", chore: input.choreId, data: { closed } });
  } catch (error) {
    await deps.log.line("merger", `${input.choreId}: could not close superseded pull requests: ${maskSecrets((error as Error).message)}`, { event: "pr.superseded_error", chore: input.choreId });
  }
}

async function act(deps: ChoreDeps, input: ChoreInput, pr: PrRef | undefined, verdict: MergeVerdict): Promise<void> {
  if (pr === undefined) return;
  if (verdict.merge) {
    const result = await deps.github.squashMerge(pr.number);
    await deps.git.pullBase();
    await deps.log.line("merger", `${input.choreId}: merged #${pr.number}${result === "already_merged" ? " (already merged)" : ""}`, { event: "pr.merged", chore: input.choreId });
    await closeSuperseded(deps, input, pr);
    return;
  }
  await deps.github.label(pr.number, NEEDS_HUMAN_LABEL);
  await deps.log.line("merger", `${input.choreId}: left #${pr.number} open for a human: ${verdict.why}`, { event: "pr.needs_human", chore: input.choreId });
}

function mergeStep(deps: ChoreDeps): ToolDefinition {
  return step<keyof StepArgs>("merge", "Merge or hand the pull request to a human", async (a) => {
    const gated = !isSkipped(a.publish) && a.gate.skipped !== true;
    const review = gated && a.gate.gate === "OK" ? parseReview(a.review) : undefined;
    if (review !== undefined) await deps.log.line("reviewer", `${a.input.choreId}: ${review.approve ? "approved" : "not approved"} (${review.risk} risk): ${review.summary}`, { event: "review.finished", chore: a.input.choreId, data: { approve: review.approve, risk: review.risk } });
    const files = [...new Set([...(a.input.chore.kind === "sonar" ? [a.input.chore.file] : []), ...a.check.files])];
    const facts = { checksPassed: a.check.passed, gate: gated ? a.gate.gate : undefined, review, triageRisk: a.input.triageRisk, autoMergeRisk: deps.cfg.shift.autoMergeRisk, files };
    const verdict = mergeDecision(facts);
    const pr = isSkipped(a.publish) ? undefined : a.publish.pr;
    await act(deps, a.input, pr, verdict);
    const outcome: ChoreOutcome = { ...outcomeBase(a.input), status: verdict.status, why: verdict.why, checks: a.check, tirion: a.fix, startedAt: a.prepare.startedAt, finishedAt: deps.now().toISOString() };
    if (pr !== undefined) outcome.pr = pr;
    if (gated) outcome.gate = a.gate.gate;
    if (review !== undefined) outcome.review = review;
    if (a.gate.newIssues.length > 0) outcome.newIssues = a.gate.newIssues;
    return outcome;
  });
}

export function choreTools(deps: ChoreDeps): ToolDefinition[] {
  return [prepareStep(deps), fixStep(deps), checkStep(deps), publishStep(deps), gateStep(deps), mergeStep(deps)];
}

const ARGS: Record<string, JsonObject> = {
  prepare: { input: "{{input}}" },
  fix: { input: "{{input}}", prepare: "{{nodes.prepare.content}}" },
  check: { input: "{{input}}", prepare: "{{nodes.prepare.content}}", fix: "{{nodes.fix.content}}" },
  publish: { input: "{{input}}", prepare: "{{nodes.prepare.content}}", fix: "{{nodes.fix.content}}", check: "{{nodes.check.content}}" },
  gate: { input: "{{input}}", prepare: "{{nodes.prepare.content}}", check: "{{nodes.check.content}}", publish: "{{nodes.publish.content}}" },
  merge: {
    input: "{{input}}",
    prepare: "{{nodes.prepare.content}}",
    fix: "{{nodes.fix.content}}",
    check: "{{nodes.check.content}}",
    publish: "{{nodes.publish.content}}",
    gate: "{{nodes.gate.content}}",
    review: "{{nodes.review.content}}",
  },
};

export function buildChoreWorkflow(tools: readonly ToolDefinition[], reviewer: AgentSpec): AgentWorkflow {
  const byStep = (id: string) => {
    const found = tools.find((t) => t.name === `chore_${id}`);
    if (found === undefined) throw new Error(`missing tool for step ${id}`);
    return toolStep(id, found, { arguments: ARGS[id] ?? {} });
  };
  return defineWorkflow({
    id: "nightshift-chore",
    name: "Night Shift chore",
    steps: [
      inputStep("input"),
      byStep("prepare"),
      byStep("fix"),
      byStep("check"),
      byStep("publish"),
      byStep("gate"),
      agentStep("review", reviewer, { input: "{{nodes.gate.content.reviewPrompt}}" }),
      byStep("merge"),
      outputStep("final", { inputFrom: "nodes.merge.content" }),
    ],
  }).workflow;
}

export function createCheckpointSaver(dir: string): AgentWorkflowStreamEventHandler {
  return async (event) => {
    if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
    const cp = event.checkpoint;
    await writeJsonAtomic(join(dir, "checkpoint.json"), cp);
    await appendJsonLine(join(dir, "checkpoints.jsonl"), { at: cp.createdAt, id: cp.id, phase: cp.phase, superstep: cp.superstep, completed: cp.completedNodeIds, next: cp.nextNodeIds });
  };
}

export function stepPosition(cp: AgentWorkflowCheckpoint): { name: string; k: number } {
  const name = cp.nextNodeIds[0] ?? "final";
  return { name, k: STEP_IDS.indexOf(name as (typeof STEP_IDS)[number]) + 1 };
}

export interface ChoreMachineOptions {
  deps: ChoreDeps;
  providers: ProviderRegistry;
  reviewer: AgentSpec;
}

export interface ChoreRunOptions {
  checkpoint?: AgentWorkflowCheckpoint;
  onEvent?: AgentWorkflowStreamEventHandler;
  signal?: AbortSignal;
}

export interface ChoreMachine {
  workflow: AgentWorkflow;
  run(input: ChoreInput, options?: ChoreRunOptions): Promise<ChoreOutcome | undefined>;
}

function errorOutcome(input: ChoreInput, output: AgentWorkflowRunOutput): ChoreOutcome {
  const failed = output.steps.find((s) => s.status === "failed");
  const error = `${failed?.nodeId ?? "workflow"}: ${failed?.error ?? output.statusReason ?? output.status}`;
  return { ...outcomeBase(input), status: "error", why: error, error, checks: null, tirion: null, startedAt: output.startedAt, finishedAt: output.endedAt };
}

/** Builds the same tools, workflow and runtime in every process, so a checkpoint from one process resumes in another. */
export function createChoreMachine(options: ChoreMachineOptions): ChoreMachine {
  const tools = choreTools(options.deps);
  const workflow = buildChoreWorkflow(tools, options.reviewer);
  const registry = new ToolRegistry({ validateInput: true });
  for (const t of tools) registry.register(t);
  const runtime = new OmegaRuntime({ tools: registry, providers: options.providers });
  return {
    workflow,
    async run(input, runOptions = {}) {
      const runner = new AgentWorkflowRunner({ runtime, agents: [options.reviewer], journal: false, ...(runOptions.onEvent ? { onEvent: runOptions.onEvent } : {}) });
      const runInput = { input: toJson(input), ...(runOptions.signal ? { signal: runOptions.signal } : {}) };
      const output = runOptions.checkpoint ? await runner.resume(workflow, runInput, { checkpoint: runOptions.checkpoint }) : await runner.run(workflow, runInput);
      if (runOptions.signal?.aborted === true) return undefined;
      return output.status === "succeeded" ? (output.output as unknown as ChoreOutcome) : errorOutcome(input, output);
    },
  };
}
