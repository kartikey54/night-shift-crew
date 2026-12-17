import {
  ChatCompletionsCompatibleProvider,
  createOmega,
  createProviderFromModel,
  withModelFallbacks,
  ProviderRegistry,
  type AgentSpec,
  type ContentPart,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OmegaApp,
} from "@future-agi/omega-core";
import type { CheckResult } from "./checks.ts";
import { modelList, RISKS, type GatewayConfig, type ModelsConfig, type Risk } from "./config.ts";
import { rateLimitDelay, type PauseForRateLimit } from "./rate-limit.ts";
import { extractJson, isRecord } from "./json.ts";
import type { RunLog } from "./log.ts";
import { choreBrief, type Chore, type ScoutedChore } from "./chores.ts";
import type { GateStatus } from "./sonar.ts";

export type { Risk } from "./config.ts";

export interface TriageDecision {
  id: string;
  decision: "fix" | "skip";
  risk: Risk;
  reason: string;
}

export interface TriageResult {
  decisions: TriageDecision[];
  order: string[];
  fallback: boolean;
}

export interface ReviewVerdict {
  approve: boolean;
  risk: Risk;
  summary: string;
  concerns: string[];
  skipped?: boolean;
}

/** Sent as the review step input when there is nothing to review; the reviewer provider answers it with no model call. */
export const REVIEW_SKIP = "NIGHTSHIFT_REVIEW_SKIPPED";
export const DIFF_LINE_LIMIT = 400;

export interface CallOptions {
  maxOutputTokens?: number;
}

export type AgentCaller = (agentId: string, input: string, options?: CallOptions) => Promise<string>;

export const TRIAGE_BATCH_SIZE = 12;
export const TRIAGE_MAX_OUTPUT_TOKENS = 16_000;
const RAW_REPLY_CHARS = 2000;
export type FileExists = (file: string) => boolean;

const JSON_ONLY = "Reply with one JSON object only. No prose, no code fences.";

export function triageSpec(model: string): AgentSpec {
  return {
    id: "triage",
    name: "Triage",
    model,
    temperature: 0,
    instructions: [
      "You triage chores for an overnight bot that does them with small pull requests.",
      "A chore either fixes SonarQube issues in one file or upgrades one npm dependency.",
      "For each candidate chore decide fix or skip, and rate the risk that the change alters behaviour: low, medium or high.",
      "Skip chores that need design decisions, public API changes or big rewrites. A major upgrade of a runtime dependency is never low risk.",
      'Return {"decisions":[{"id":"...","decision":"fix"|"skip","risk":"low"|"medium"|"high","reason":"..."}],"order":["id", ...]}.',
      "order lists the chores to fix, safest and most valuable first. Use only the ids you were given.",
      JSON_ONLY,
    ].join("\n"),
  };
}

export function reviewerSpec(model: string): AgentSpec {
  return {
    id: "reviewer",
    name: "Reviewer",
    model,
    temperature: 0,
    instructions: [
      "You review a small pull request made by a bot that fixes SonarQube issues, fixes one failing quality gate condition or upgrades one npm dependency. Be strict.",
      "Approve only if the diff does exactly what the chore says, keeps behaviour the same and touches nothing else.",
      "For an upgrade, only that one package may change in package.json; code or test changes must be needed by the new version.",
      'Return {"approve":true|false,"risk":"low"|"medium"|"high","summary":"one sentence","concerns":["..."]}.',
      JSON_ONLY,
    ].join("\n"),
  };
}

export function reporterSpec(model: string): AgentSpec {
  return {
    id: "reporter",
    name: "Reporter",
    model,
    temperature: 0.3,
    instructions: [
      "You write the opening paragraph of a morning report about an overnight bot shift.",
      "Plain, honest and a little warm. Use one or two short sentences. A little playfulness is fine. No em-dashes.",
      "Use only the numbers and facts you are given. Never invent or round numbers.",
    ].join("\n"),
  };
}

function triageItem(c: ScoutedChore): Record<string, unknown> {
  if (c.kind === "dependency") {
    return { id: c.id, kind: c.kind, package: c.name, section: c.section, current: c.current, latest: c.latest, bump: c.bump };
  }
  return {
    id: c.id,
    kind: c.kind,
    rule: c.rule,
    ruleName: c.ruleName,
    file: c.file,
    severity: c.severity,
    types: c.types,
    issues: c.issues.map((i) => ({ line: i.line ?? null, message: i.message })),
  };
}

export function triagePrompt(chores: readonly ScoutedChore[]): string {
  return `Candidate chores (kind "sonar" fixes SonarQube issues, kind "dependency" upgrades one npm package):\n${JSON.stringify(chores.map(triageItem), null, 2)}`;
}

export function trimDiff(diff: string, maxLines = DIFF_LINE_LIMIT): string {
  const lines = diff.split("\n");
  if (lines.length <= maxLines) return diff;
  return `${lines.slice(0, maxLines).join("\n")}\n... trimmed ${lines.length - maxLines} lines`;
}

export interface ReviewInput {
  chore: Chore;
  diff: string;
  checks: CheckResult;
  gate: GateStatus | "TIMEOUT";
}

export function reviewPrompt(input: ReviewInput): string {
  return [
    choreBrief(input.chore),
    `Checks: ${input.checks.passed ? "passed" : "failed"}. ${input.checks.testSummary}. ${input.checks.lintSummary}.`,
    `Changed: ${input.checks.files.join(", ")} (+${input.checks.added} -${input.checks.removed})`,
    `SonarQube quality gate on the pull request: ${input.gate}`,
    `Diff:\n${trimDiff(input.diff)}`,
  ].join("\n\n");
}

function isRisk(value: unknown): value is Risk {
  return typeof value === "string" && (RISKS as readonly string[]).includes(value);
}

export function riskAtMost(risk: Risk, limit: Risk): boolean {
  return RISKS.indexOf(risk) <= RISKS.indexOf(limit);
}

function atLeast(risk: Risk, floor: Risk): Risk {
  return riskAtMost(floor, risk) ? risk : floor;
}

/** Rules whose fixes in test and example code are mechanical enough to keep a low model rating. */
export const MECHANICAL_TEST_RULES: ReadonlySet<string> = new Set([
  "javascript:S5332", // clear-text http:// URLs in tests
  "javascript:S7773", // Number methods instead of globals
  "javascript:S2871", // sort() with a compare function
]);

export function isTestOrExample(file: string): boolean {
  return file.startsWith("test/") || file.startsWith("examples/");
}

function isVulnerability(chore: Chore): boolean {
  return chore.kind === "sonar" && chore.types.includes("VULNERABILITY");
}

function inTestCode(chore: Chore): boolean {
  return chore.kind === "sonar" && isTestOrExample(chore.file);
}

export interface RiskRule {
  name: string;
  matches: (chore: Chore, modelRisk: Risk) => boolean;
  /** The final risk is at least this. */
  floor: Risk;
}

/** The deterministic risk rules after triage. The first matching row sets the floor; no match keeps the model's risk. */
export const RISK_RULES: readonly RiskRule[] = [
  { name: "blocker anywhere", matches: (c) => c.kind === "sonar" && c.severity === "BLOCKER", floor: "high" },
  { name: "vulnerability in product code", matches: (c) => isVulnerability(c) && !inTestCode(c), floor: "high" },
  {
    name: "mechanical vulnerability fix in test code",
    matches: (c, model) => isVulnerability(c) && model === "low" && c.kind === "sonar" && MECHANICAL_TEST_RULES.has(c.rule),
    floor: "low",
  },
  { name: "vulnerability in test code", matches: (c) => isVulnerability(c), floor: "medium" },
  { name: "major runtime dependency upgrade", matches: (c) => c.kind === "dependency" && c.bump === "major" && c.section === "dependencies", floor: "medium" },
];

export function guardRisk(chore: Chore, risk: Risk): Risk {
  const rule = RISK_RULES.find((r) => r.matches(chore, risk));
  return rule === undefined ? risk : atLeast(risk, rule.floor);
}

/** Drops chores that cannot be worked: a Sonar chore whose file is gone, a dependency already at latest. */
export function isWorkable(chore: ScoutedChore, fileExists: FileExists): boolean {
  return chore.kind === "sonar" ? fileExists(chore.file) : chore.current !== chore.latest;
}

function decide(chore: ScoutedChore, raw: Record<string, unknown> | undefined): TriageDecision {
  if (raw === undefined) return { id: chore.id, decision: "skip", risk: "medium", reason: "not triaged by the model" };
  const risk = guardRisk(chore, isRisk(raw.risk) ? raw.risk : "medium");
  const decision = raw.decision === "fix" ? "fix" : "skip";
  return { id: chore.id, decision, risk, reason: typeof raw.reason === "string" ? raw.reason : "" };
}

function orderOf(decisions: readonly TriageDecision[], rawOrder: unknown): string[] {
  const fixIds = new Set(decisions.filter((d) => d.decision === "fix").map((d) => d.id));
  const requested = Array.isArray(rawOrder) ? rawOrder.filter((id): id is string => typeof id === "string" && fixIds.has(id)) : [];
  const unique = [...new Set(requested)];
  return [...unique, ...[...fixIds].filter((id) => !unique.includes(id))];
}

/** Applies the deterministic rules to a model reply; undefined means the reply had no usable decisions. */
export function guardTriage(raw: unknown, chores: readonly ScoutedChore[], fileExists: FileExists): TriageResult | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.decisions)) return undefined;
  const byId = new Map<string, Record<string, unknown>>();
  for (const item of raw.decisions) {
    if (isRecord(item) && typeof item.id === "string") byId.set(item.id, item);
  }
  const decisions = chores.filter((c) => isWorkable(c, fileExists)).map((c) => decide(c, byId.get(c.id)));
  return { decisions, order: orderOf(decisions, raw.order), fallback: false };
}

/** Plain code-point order, so the "~" placeholder sorts after every date (localeCompare puts it first). */
function byCodePoint(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function oldestOf(chore: ScoutedChore): string {
  return chore.kind === "sonar" && chore.oldest !== "" ? chore.oldest : "~";
}

export function fallbackTriage(chores: readonly ScoutedChore[], fileExists: FileExists): TriageResult {
  const kept = chores.filter((c) => isWorkable(c, fileExists));
  const sorted = [...kept].sort((a, b) => byCodePoint(oldestOf(a), oldestOf(b)) || byCodePoint(a.id, b.id));
  const decisions = sorted.map((c): TriageDecision => ({ id: c.id, decision: "fix", risk: guardRisk(c, "medium"), reason: "fallback: triage reply unusable" }));
  return { decisions, order: decisions.map((d) => d.id), fallback: true };
}

export function batches<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
  return out;
}

async function triageBatch(call: AgentCaller, chores: readonly ScoutedChore[], fileExists: FileExists, log: RunLog, label: string): Promise<TriageResult> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const reply = await call("triage", triagePrompt(chores), { maxOutputTokens: TRIAGE_MAX_OUTPUT_TOKENS });
      const result = guardTriage(extractJson(reply), chores, fileExists);
      if (result !== undefined) return result;
      const data = { batch: label, attempt, replyChars: reply.length, reply: reply.slice(0, RAW_REPLY_CHARS) };
      await log.line("triage", `${label}: reply ${attempt} could not be parsed`, { event: "triage.unparsed", data });
    } catch (error) {
      if (rateLimitDelay(error) !== undefined || (error as Error).name === "AbortError") throw error;
      await log.line("triage", `${label}: model call ${attempt} failed: ${(error as Error).message}`, { event: "triage.error" });
    }
  }
  await log.line("triage", `${label}: falling back to fix everything as medium risk, oldest first`, { event: "triage.fallback", data: { batch: label } });
  return fallbackTriage(chores, fileExists);
}

/** Triages in batches of TRIAGE_BATCH_SIZE chores; the global order is batch order, then the order within each batch. */
export async function runTriage(call: AgentCaller, chores: readonly ScoutedChore[], fileExists: FileExists, log: RunLog): Promise<TriageResult> {
  const merged: TriageResult = { decisions: [], order: [], fallback: false };
  const groups = batches(chores, TRIAGE_BATCH_SIZE);
  for (const [index, group] of groups.entries()) {
    const result = await triageBatch(call, group, fileExists, log, `batch ${index + 1} of ${groups.length}`);
    merged.decisions.push(...result.decisions);
    merged.order.push(...result.order);
    merged.fallback ||= result.fallback;
  }
  return merged;
}

const UNPARSED: ReviewVerdict = { approve: false, risk: "high", summary: "reviewer reply could not be parsed", concerns: [] };

export function parseReview(text: string): ReviewVerdict {
  const raw = extractJson(text);
  if (!isRecord(raw)) return { ...UNPARSED };
  if (raw.skipped === true) return { approve: false, risk: "high", summary: "review skipped", concerns: [], skipped: true };
  if (typeof raw.approve !== "boolean") return { ...UNPARSED };
  return {
    approve: raw.approve,
    risk: isRisk(raw.risk) ? raw.risk : "high",
    summary: typeof raw.summary === "string" ? raw.summary : "",
    concerns: Array.isArray(raw.concerns) ? raw.concerns.filter((c): c is string => typeof c === "string") : [],
  };
}

export function textOf(content: string | readonly ContentPart[]): string {
  if (typeof content === "string") return content;
  return content.map((part) => ("text" in part && typeof part.text === "string" ? part.text : "")).join("");
}

function lastUserText(request: ModelRequest): string {
  const user = [...request.messages].reverse().find((m) => m.role === "user");
  return user === undefined ? "" : textOf(user.content).trim();
}

/** Wraps the reviewer's provider so a REVIEW_SKIP input is answered locally with no model call. Streaming is hidden so every call goes through generate. */
export function skipAwareProvider(inner: ModelProvider): ModelProvider {
  const skipped: ModelResponse = { content: '{"skipped":true}' };
  const generate = (request: ModelRequest): Promise<ModelResponse> =>
    lastUserText(request) === REVIEW_SKIP ? Promise.resolve(skipped) : inner.generate(request);
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "generate") return generate;
      if (prop === "stream") return undefined;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export type ProviderFactory = (spec: string) => ModelProvider;

export const defaultProviderFactory: ProviderFactory = (spec) => createProviderFromModel(spec, { providerDefaults: { serverTools: false } });

export function gatewayProviderFactory(gateways: Record<string, GatewayConfig> = {}, env: NodeJS.ProcessEnv = process.env): ProviderFactory {
  return (spec) => {
    const colon = spec.indexOf(":");
    const gateway = spec.slice(0, colon);
    if (!Object.hasOwn(gateways, gateway)) return defaultProviderFactory(spec);
    const { baseUrl, apiKeyEnv } = gateways[gateway] as GatewayConfig;
    const token = () => {
      const key = env[apiKeyEnv];
      if (!key) throw new Error(`${apiKeyEnv} is not set for gateway ${gateway}`);
      return key;
    };
    return new ChatCompletionsCompatibleProvider({ id: spec, model: spec.slice(colon + 1), baseUrl, token });
  };
}

type AgentRole = keyof ModelsConfig;
const AGENT_ROLES = ["triage", "reviewer", "reporter"] as const;
const roleProviderId = (role: AgentRole): string => `nightshift:${role}`;

interface ProviderHooks {
  log?: RunLog;
  now?: () => Date;
  pause?: PauseForRateLimit;
  signal?: AbortSignal;
}

function shortModel(spec: string): string {
  return spec.slice(spec.indexOf(":") + 1);
}

function roleProvider(role: AgentRole, [primary, ...alternates]: readonly ModelProvider[], hooks: ProviderHooks): ModelProvider {
  if (primary === undefined) throw new Error(`No model configured for ${role}`);
  const lastLogged = new Map<string, number>();
  const pendingLogs: Promise<void>[] = [];
  const chain = withModelFallbacks(primary, alternates, {
    onFallback({ from, to, error }) {
      const key = `${from} -> ${to}`;
      const now = hooks.now?.().getTime() ?? Date.now();
      if (hooks.log === undefined || now - (lastLogged.get(key) ?? -Infinity) < 3_600_000) return;
      lastLogged.set(key, now);
      const reason = rateLimitDelay(error) === undefined ? "failed" : "rate limited";
      pendingLogs.push(hooks.log.line(role, `${role}: ${shortModel(from)} ${reason}, using ${shortModel(to)}`, { event: "model.fallback", data: { from, to, reason } }));
    },
  });
  // Use generate so stream preambles cannot prevent Omega from trying a fallback.
  const generate = async (request: ModelRequest): Promise<ModelResponse> => {
    const signal = hooks.signal ?? request.signal;
    signal?.throwIfAborted();
    while (true) {
      try {
        return await chain.generate(signal === undefined ? request : { ...request, signal });
      } catch (error) {
        const delay = rateLimitDelay(error);
        if (delay === undefined || hooks.pause === undefined) throw error;
        await Promise.all(pendingLogs.splice(0));
        await hooks.pause(role, delay);
        signal?.throwIfAborted();
      } finally {
        await Promise.all(pendingLogs.splice(0));
      }
    }
  };
  const provider = { id: roleProviderId(role), supports: chain.supports ?? ["text"], honorsMaxOutputTokens: chain.honorsMaxOutputTokens, generate };
  return role === "reviewer" ? skipAwareProvider(provider) : provider;
}

export function buildProviders(models: ModelsConfig, make: ProviderFactory = defaultProviderFactory, hooks: ProviderHooks = {}): ProviderRegistry {
  const registry = new ProviderRegistry();
  const physical = new Map<string, ModelProvider>();
  const providerOf = (spec: string) => {
    const provider = physical.get(spec) ?? make(spec);
    physical.set(spec, provider);
    return provider;
  };
  for (const role of AGENT_ROLES) registry.register(roleProvider(role, modelList(models[role]).map(providerOf), hooks));
  return registry;
}

export interface Crew {
  app: OmegaApp;
  providers: ProviderRegistry;
  reviewer: AgentSpec;
  call: AgentCaller;
}

export function createCrew(models: ModelsConfig, make: ProviderFactory = defaultProviderFactory, hooks: ProviderHooks = {}): Crew {
  const providers = buildProviders(models, make, hooks);
  const reviewer = reviewerSpec(roleProviderId("reviewer"));
  const app = createOmega({ providers, agents: [triageSpec(roleProviderId("triage")), reporterSpec(roleProviderId("reporter")), reviewer], askAgents: false });
  const call: AgentCaller = async (agentId, input, options = {}) => {
    const settings = options.maxOutputTokens === undefined ? {} : { modelSettings: { maxOutputTokens: options.maxOutputTokens } };
    return textOf((await app.run(agentId, input, settings)).content);
  };
  return { app, providers, reviewer, call };
}
