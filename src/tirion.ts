import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import { finished } from "node:stream/promises";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CommandSubagentRunner,
  createShellSubagentProfile,
  LocalSandbox,
  type SubagentRunInput,
  type SubagentRunResult,
  type SubagentRunStatus,
} from "@future-agi/omega-core";
import type { TirionConfig, TirionModel } from "./config.ts";
import { conditionText, gateDetails, type Chore, type DependencyChore, type GateChore, type SonarChore } from "./chores.ts";
import { targetRange } from "./deps.ts";
import { rateLimitDelay } from "./rate-limit.ts";
import { readJson, writeJsonAtomic } from "./store.ts";

export interface TirionStreamFacts {
  sessionId?: string;
  model?: string;
  finalText: string;
  outcome?: string;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  evidence: string[];
}

/** Usage totals cover every completed launch in this chore attempt, including cooldown retries. */
export interface TirionResult extends TirionStreamFacts {
  status: SubagentRunStatus;
  exitCode: number;
  durationMs: number;
  streamPath: string;
  rateLimitMs?: number;
}

/** The env vars Tirion needs; LocalSandbox also passes PATH, HOME and the temp vars. */
export const TIRION_ENV = ["CLIPROXY_API_KEY", "SONAR_TOKEN"];

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj {
  return typeof value === "object" && value !== null ? (value as Obj) : {};
}

function parseLine(line: string): Obj | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null ? (parsed as Obj) : undefined;
  } catch {
    return undefined;
  }
}

const EVIDENCE = /vortex|sonarqube|sonarcloud|quality gate/i;

function evidenceLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && EVIDENCE.test(l));
}

function toolEvidence(data: Obj): string[] {
  const name = typeof data.tool_name === "string" ? data.tool_name : "";
  if (!EVIDENCE.test(name)) return [];
  return [`${name}: ${JSON.stringify(data.content ?? "").slice(0, 300)}`];
}

function applyCost(facts: TirionStreamFacts, cost: Obj): void {
  if (typeof cost.input_tokens === "number") facts.inputTokens = cost.input_tokens;
  if (typeof cost.output_tokens === "number") facts.outputTokens = cost.output_tokens;
  if (typeof cost.estimated_usd_micros === "number") facts.costUsd = cost.estimated_usd_micros / 1_000_000;
}

function applyEvent(facts: TirionStreamFacts, event: Obj, deltas: string[]): void {
  const data = obj(event.data);
  switch (event.type) {
    case "stream_header":
      if (typeof data.session_id === "string") facts.sessionId = data.session_id;
      if (typeof data.model === "string") facts.model = data.model;
      return;
    case "text_delta":
      if (typeof event.data === "string") deltas.push(event.data);
      return;
    case "tool_call_started":
      facts.toolCalls += 1;
      return;
    case "tool_call_completed":
      facts.evidence.push(...toolEvidence(data));
      return;
    case "completed":
      if (typeof data.text === "string") facts.finalText = data.text;
      return;
    case "session_usage":
      applyCost(facts, obj(data.cost));
      return;
    case "run_outcome":
      if (typeof obj(data.outcome).status === "string") facts.outcome = obj(data.outcome).status as string;
      return;
    default:
      return;
  }
}

/** Reads a Tirion `--format jsonl` stream. Lines that are not JSON objects are skipped. */
export function parseTirionStream(jsonl: string): TirionStreamFacts {
  const facts: TirionStreamFacts = { finalText: "", toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, evidence: [] };
  const deltas: string[] = [];
  for (const line of jsonl.split("\n")) {
    const event = parseLine(line);
    if (event !== undefined) applyEvent(facts, event, deltas);
  }
  if (facts.finalText === "") facts.finalText = deltas.join("");
  facts.evidence.unshift(...evidenceLines(facts.finalText));
  return facts;
}

function finishRules(testCommand: string): string[] {
  return [
    `- Run the test suite with exactly \`${testCommand}\` and make sure it passes before you finish. The checker runs this same command in this directory, so do not use a different test command.`,
    `- Do not commit or push. Leave the changes in the working tree.`,
    `- Finish with a short summary of what you changed.`,
  ];
}

function sonarPrompt(chore: SonarChore, testCommand: string): string[] {
  return [
    `Fix these SonarQube issues in this repository.`,
    ``,
    `Rule: ${chore.rule} (${chore.ruleName})`,
    `Issues:`,
    chore.issues.map((i) => `- ${i.file}:${i.line ?? "?"} ${i.message} (${i.key})`).join("\n"),
    ``,
    `House rules:`,
    `- Fix only these issues. Do not refactor anything else.`,
    `- Keep behaviour exactly the same.`,
    `- Do not add dependencies and do not touch lockfiles.`,
    `- Do not touch tests unless an issue is in a test file.`,
    `- Dependencies are already installed. Do not run npm install or npm ci.`,
    ...finishRules(testCommand),
  ];
}

function dependencyPrompt(chore: DependencyChore, installCommand: string, testCommand: string): string[] {
  return [
    `Upgrade the npm package ${chore.name} from ${chore.current} to ${chore.latest} (${chore.bump} bump) in this repository.`,
    ``,
    `Steps:`,
    `- In package.json, change only the ${chore.section} entry for ${chore.name}, from "${chore.range}" to "${targetRange(chore.range, chore.latest)}". Keep the range style the file already uses.`,
    `- Run \`${installCommand}\` to install it.`,
    `- Adapt code or tests only if the new version requires it. Keep behaviour the same.`,
    ``,
    `House rules:`,
    `- Do not change, add or remove any other dependency.`,
    `- Do not create or touch lockfiles.`,
    ...finishRules(testCommand),
  ];
}

function gatePrompt(chore: GateChore, testCommand: string): string[] {
  return [
    `The SonarQube quality gate on ${chore.branch} is failing. Bring this condition back under its threshold.`,
    ``,
    `Failing condition: ${conditionText(chore.condition)}`,
    ``,
    ...gateDetails(chore),
    ``,
    `You may change only these files: ${chore.files.join(", ")}`,
    ``,
    `House rules:`,
    `- Make the smallest change that brings the condition back under the threshold.`,
    `- Keep behaviour exactly the same.`,
    `- Do not change any test assertion.`,
    `- Do not weaken any setting: no SonarQube exclusions, no lint, compiler, test or coverage settings, no thresholds.`,
    `- Do not add dependencies and do not touch lockfiles.`,
    `- Dependencies are already installed. Do not run npm install or npm ci.`,
    ...finishRules(testCommand),
  ];
}

function promptParts(chore: Chore, installCommand: string, testCommand: string): string[] {
  if (chore.kind === "dependency") return dependencyPrompt(chore, installCommand, testCommand);
  return chore.kind === "gate" ? gatePrompt(chore, testCommand) : sonarPrompt(chore, testCommand);
}

export function buildFixPrompt(chore: Chore, installCommand: string, testCommand: string, priorFailure?: string): string {
  const parts = promptParts(chore, installCommand, testCommand);
  if (priorFailure !== undefined && priorFailure.trim() !== "") {
    parts.push(``, `A previous attempt failed. Fix the cause too:`, priorFailure.trim());
  }
  return `${parts.join("\n")}\n`;
}

export function tirionSessionId(choreId: string, attempt: number): string {
  return `ns-${choreId}-a${attempt}`;
}

export interface TirionArgsInput {
  worktree: string;
  promptFile: string;
  sessionId: string;
  mode: string;
  access: string;
  permissionMode: string;
  resume: boolean;
  model?: TirionModel;
}

export function tirionArgs(o: TirionArgsInput): string[] {
  const args = ["-C", o.worktree, "--prompt", `@${o.promptFile}`, "--format", "jsonl", "--mode", o.mode, "--access", o.access];
  args.push("--prompt-permission-mode", o.permissionMode, "--session-id", o.sessionId);
  if (o.model !== undefined) args.push("--build-provider-profile", o.model.providerProfile, "--build-base-model", o.model.baseModel);
  if (o.resume) args.push("--resume-existing");
  return args;
}

export interface FixRequest {
  chore: Chore;
  attempt: number;
  worktree: string;
  workDir: string;
  installCommand: string;
  /** The exact test command the checker runs afterwards. */
  testCommand: string;
  priorFailure?: string;
  resume: boolean;
}

export interface TirionWorker {
  fix(request: FixRequest): Promise<TirionResult>;
}

export interface SubagentRunnerLike {
  run(input: SubagentRunInput): Promise<SubagentRunResult>;
}

type RunStatus = Pick<TirionResult, "status" | "exitCode" | "durationMs">;

interface Launch {
  sessionId: string;
  model?: TirionModel;
  resume: boolean;
}

function failureDelay(jsonl: string, result: SubagentRunResult): number | undefined {
  const diagnostics = jsonl.split("\n").filter((line) => {
    if (line.trim() === "") return false;
    const event = parseLine(line);
    return event === undefined || /^(?:error|failed|run_outcome)$/i.test(String(event.type));
  });
  return rateLimitDelay([result.stderr, result.summary, ...diagnostics].join("\n"))
    ?? (/(?:rate_limit_error|cooling down|\bHTTP\s+429\b)/i.test(jsonl) ? rateLimitDelay(jsonl) : undefined);
}

async function runOnce(cfg: TirionConfig, runner: SubagentRunnerLike, request: FixRequest, launch: Launch): Promise<TirionResult> {
  const promptFile = join(request.workDir, "prompt.md");
  const firstStream = join(request.workDir, "tirion.jsonl");
  const streamPath = existsSync(firstStream) ? join(request.workDir, `tirion-${randomUUID()}.jsonl`) : firstStream;
  const args = tirionArgs({ ...launch, worktree: request.worktree, promptFile, mode: cfg.mode, access: cfg.access, permissionMode: cfg.permissionMode });
  const timeoutMs = Math.round(cfg.timeoutMinutes * 60_000);
  const profile = createShellSubagentProfile({ id: "tirion", name: "Tirion", command: cfg.command, args, timeoutMs });
  const sandbox = new LocalSandbox({ mode: "local", root: request.worktree, inheritEnv: false, secretEnv: [...TIRION_ENV] });
  const stream = createWriteStream(streamPath, { flags: "wx" });
  const streamFinished = finished(stream);
  void streamFinished.catch(() => undefined); // Await in finally, including if the stream fails during the run.
  const started = Date.now();
  let result: SubagentRunResult | undefined;
  let rateLimitMs: number | undefined;
  try {
    await once(stream, "open");
    result = await runner.run({
      task: `Fix ${request.chore.id}`,
      profile,
      sandbox,
      parent: { agentId: "fixer" },
      timeoutMs,
      onStdoutChunk: (chunk) => void stream.write(chunk),
    });
  } catch (error) {
    rateLimitMs = rateLimitDelay(error);
    if (rateLimitMs === undefined) throw error;
  } finally {
    stream.end();
    try {
      await streamFinished;
    } finally {
      await sandbox.dispose();
    }
  }
  const jsonl = await readFile(streamPath, "utf8");
  const facts = parseTirionStream(jsonl);
  if (facts.model === undefined && launch.model !== undefined) facts.model = launch.model.baseModel;
  const run: RunStatus = result ?? { status: "failed", exitCode: 1, durationMs: Date.now() - started };
  if (result?.status === "failed") rateLimitMs = failureDelay(jsonl, result);
  return { ...facts, status: run.status, exitCode: run.exitCode, durationMs: run.durationMs, streamPath,
    ...(rateLimitMs === undefined ? {} : { rateLimitMs }) };
}

type Totals = Pick<TirionResult, "toolCalls" | "inputTokens" | "outputTokens" | "costUsd" | "durationMs" | "evidence">;

function addTotals(prior: Totals, next: TirionResult): TirionResult {
  return {
    ...next,
    toolCalls: prior.toolCalls + next.toolCalls,
    inputTokens: prior.inputTokens + next.inputTokens,
    outputTokens: prior.outputTokens + next.outputTokens,
    costUsd: prior.costUsd + next.costUsd,
    durationMs: prior.durationMs + next.durationMs,
    evidence: [...prior.evidence, ...next.evidence],
  };
}

interface Progress {
  cycle: number;
  modelIndex: number;
  totals?: Totals;
  longestDelay?: number;
  result?: TirionResult;
}

async function runWithResume(cfg: TirionConfig, runner: SubagentRunnerLike, request: FixRequest, launch: Launch): Promise<TirionResult> {
  const first = await runOnce(cfg, runner, request, launch);
  const noSession = launch.resume && first.status === "failed" && first.sessionId === undefined && first.rateLimitMs === undefined;
  return noSession ? addTotals(first, await runOnce(cfg, runner, request, { ...launch, resume: false })) : first;
}

async function runModels(cfg: TirionConfig, runner: SubagentRunnerLike, request: FixRequest): Promise<TirionResult> {
  const statePath = join(request.workDir, "tirion-progress.json");
  const saved = await readJson<Progress>(statePath);
  const exhausted = saved?.result?.rateLimitMs !== undefined ? saved.result : undefined;
  if (request.resume && saved?.result !== undefined && exhausted === undefined) return saved.result;
  let progress: Progress;
  if (request.resume && saved !== undefined && exhausted === undefined) {
    progress = saved;
  } else {
    progress = { cycle: (saved?.cycle ?? -1) + 1, modelIndex: 0, ...(exhausted === undefined ? {} : { totals: exhausted }) };
  }
  // A cooldown retry starts new sessions, even when the original fix was a resume.
  let resume = request.resume && exhausted === undefined;
  const models: ReadonlyArray<TirionModel | undefined> = cfg.models?.length ? cfg.models : [undefined];
  for (;;) {
    const { cycle, modelIndex } = progress;
    const sessionId = [tirionSessionId(request.chore.id, request.attempt), cycle > 0 ? `r${cycle + 1}` : "", modelIndex > 0 ? `m${modelIndex + 1}` : ""].filter(Boolean).join("-");
    const model = models[modelIndex];
    await writeJsonAtomic(statePath, progress);
    const run = await runWithResume(cfg, runner, request, { sessionId, resume, ...(model === undefined ? {} : { model }) });
    const result = progress.totals === undefined ? run : addTotals(progress.totals, run);
    if (result.rateLimitMs === undefined || modelIndex + 1 >= models.length) {
      if (result.rateLimitMs !== undefined) result.rateLimitMs = Math.max(result.rateLimitMs, progress.longestDelay ?? 0);
      await writeJsonAtomic(statePath, { cycle, modelIndex, result });
      return result;
    }
    const longestDelay = Math.max(result.rateLimitMs, progress.longestDelay ?? 0);
    const { toolCalls, inputTokens, outputTokens, costUsd, durationMs, evidence } = result;
    progress = { cycle, modelIndex: modelIndex + 1, totals: { toolCalls, inputTokens, outputTokens, costUsd, durationMs, evidence }, longestDelay };
    resume = false;
  }
}

export function createTirionWorker(cfg: TirionConfig, runner: SubagentRunnerLike = new CommandSubagentRunner()): TirionWorker {
  return {
    async fix(request) {
      await mkdir(request.workDir, { recursive: true });
      await writeFile(join(request.workDir, "prompt.md"), buildFixPrompt(request.chore, request.installCommand, request.testCommand, request.priorFailure));
      return runModels(cfg, runner, request);
    },
  };
}
