import { createWriteStream } from "node:fs";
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
import type { TirionConfig } from "./config.ts";
import type { Chore, DependencyChore, SonarChore } from "./chores.ts";
import { targetRange } from "./deps.ts";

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

export interface TirionResult extends TirionStreamFacts {
  status: SubagentRunStatus;
  exitCode: number;
  durationMs: number;
  streamPath: string;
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

const FINISH_RULES = [
  `- Run the test suite and make sure it passes before you finish.`,
  `- Do not commit or push. Leave the changes in the working tree.`,
  `- Finish with a short summary of what you changed.`,
];

function sonarPrompt(chore: SonarChore): string[] {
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
    ...FINISH_RULES,
  ];
}

function dependencyPrompt(chore: DependencyChore, installCommand: string): string[] {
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
    ...FINISH_RULES,
  ];
}

export function buildFixPrompt(chore: Chore, installCommand: string, priorFailure?: string): string {
  const parts = chore.kind === "dependency" ? dependencyPrompt(chore, installCommand) : sonarPrompt(chore);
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
}

export function tirionArgs(o: TirionArgsInput): string[] {
  const args = ["-C", o.worktree, "--prompt", `@${o.promptFile}`, "--format", "jsonl", "--mode", o.mode, "--access", o.access];
  args.push("--prompt-permission-mode", o.permissionMode, "--session-id", o.sessionId);
  if (o.resume) args.push("--resume-existing");
  return args;
}

export interface FixRequest {
  chore: Chore;
  attempt: number;
  worktree: string;
  workDir: string;
  installCommand: string;
  priorFailure?: string;
  resume: boolean;
}

export interface TirionWorker {
  fix(request: FixRequest): Promise<TirionResult>;
}

export interface SubagentRunnerLike {
  run(input: SubagentRunInput): Promise<SubagentRunResult>;
}

async function runOnce(cfg: TirionConfig, runner: SubagentRunnerLike, request: FixRequest, resume: boolean): Promise<TirionResult> {
  const promptFile = join(request.workDir, "prompt.md");
  const streamPath = join(request.workDir, "tirion.jsonl");
  const sessionId = tirionSessionId(request.chore.id, request.attempt);
  const args = tirionArgs({ worktree: request.worktree, promptFile, sessionId, mode: cfg.mode, access: cfg.access, permissionMode: cfg.permissionMode, resume });
  const timeoutMs = Math.round(cfg.timeoutMinutes * 60_000);
  const profile = createShellSubagentProfile({ id: "tirion", name: "Tirion", command: cfg.command, args, timeoutMs });
  const sandbox = new LocalSandbox({ mode: "local", root: request.worktree, inheritEnv: false, secretEnv: [...TIRION_ENV] });
  const stream = createWriteStream(streamPath);
  try {
    const result = await runner.run({
      task: `Fix ${request.chore.id}`,
      profile,
      sandbox,
      parent: { agentId: "fixer" },
      timeoutMs,
      onStdoutChunk: (chunk) => void stream.write(chunk),
    });
    await new Promise<void>((resolve) => stream.end(resolve));
    const facts = parseTirionStream(await readFile(streamPath, "utf8"));
    return { ...facts, status: result.status, exitCode: result.exitCode, durationMs: result.durationMs, streamPath };
  } finally {
    stream.destroy();
    await sandbox.dispose();
  }
}

export function createTirionWorker(cfg: TirionConfig, runner: SubagentRunnerLike = new CommandSubagentRunner()): TirionWorker {
  return {
    async fix(request) {
      await mkdir(request.workDir, { recursive: true });
      await writeFile(join(request.workDir, "prompt.md"), buildFixPrompt(request.chore, request.installCommand, request.priorFailure));
      const first = await runOnce(cfg, runner, request, request.resume);
      const noSession = request.resume && first.status === "failed" && first.sessionId === undefined;
      return noSession ? runOnce(cfg, runner, request, false) : first;
    },
  };
}
