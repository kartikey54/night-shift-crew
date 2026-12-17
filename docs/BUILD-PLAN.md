# Night Shift crew: implementation plan

## Objective
Build the crew described in `docs/SPEC.md` as TypeScript run directly by Node 22.18+, with no build step. The only runtime dependency is `@future-agi/omega-core`. Each role is a small, testable module. The night loop survives a SIGKILL and resumes from Omega checkpoints.

## What I checked
- I read `docs/SPEC.md`, `AGENTS.md`, `package.json` and `test/fixtures/tirion-sample.jsonl`. The fixture is 66 events, 28.7 KB. It has `completed`, `session_usage`, `run_outcome` and 3 tool calls.
- The repo has no `src/` yet. There are 2 commits. `typescript` is not installed (`node_modules/.bin` is missing). `.gitignore` does not list `runs/`.
- Installed omega-core is 1.4.2. Local Node is v26.7.0. The spec requires at least 22.18.
- I ran 3 probe scripts under `$TMPDIR/nsprobe`. They tested a workflow run, a kill and resume, template typing and the CommandSubagentRunner. Results are under "Facts the probes proved" below. My cleanup command `rm -rf` was blocked, so `$TMPDIR/nsprobe` still exists. You can delete it.

## Omega signatures I checked (quoted from `.d.ts`)

**framework.d.ts**
```ts
// 1931
export declare function defineWorkflow(options: DefineWorkflowOptions): OmegaWorkflow;
// 1943-1949
export declare function inputStep(id?: string, options?: OmegaWorkflowStepOptions): OmegaWorkflowStep;
export declare function agentStep(id: string, agentLike: OmegaAgentLike, options?: OmegaAgentWorkflowStepOptions): OmegaWorkflowStep;
export declare function toolStep(id: string, toolLike: ToolName | ToolDefinition, options?: OmegaToolWorkflowStepOptions): OmegaWorkflowStep;
export declare function outputStep(id?: string, options?: OmegaWorkflowStepOptions): OmegaWorkflowStep;
// 1686
export declare function createOmega(options?: OmegaAppOptions): OmegaApp;
// 1892
export declare function tool<TInput extends JsonObject, TOutput extends JsonValue>(definition: OmegaToolDefinitionInput<TInput, TOutput>): ToolDefinition<TInput, TOutput>;
// 730-731
export interface OmegaWorkflow { readonly workflow: AgentWorkflow; ... }
// 744-760 DefineWorkflowOptions: id?, name, steps, edges?, entryNodeIds?, outputNodeId?
//   "Without `edges`, the steps run in order"
// 1074 / 1080 OmegaWorkflowStepOptions
readonly input?: JsonValue;
readonly inputFrom?: string;
// 1124-1133 OmegaToolWorkflowStepOptions
readonly arguments?: JsonObject;
readonly failOnError?: boolean;   // @default true
// 397
export type OmegaAgentLike = OmegaAgent | AgentSpec;
// 350 / 358 OmegaAppOptions
readonly providers?: ProviderRegistry | readonly ModelProvider[];
readonly tools?: ToolRegistry | readonly ToolDefinition[] | LiveToolSource;
// 1404 OmegaApp
readonly runtime: OmegaRuntime;
```

**workflow.d.ts**
```ts
// 622, 671
export declare class AgentWorkflowRunner { constructor(options?: AgentWorkflowRunnerOptions); ... }
// 685
run(workflow: AgentWorkflow, input: AgentWorkflowRunInput): Promise<AgentWorkflowRunOutput>;
// 700
resume(workflow: AgentWorkflow, input: AgentWorkflowRunInput, options: AgentWorkflowResumeOptions): Promise<AgentWorkflowRunOutput>;
// 425
readonly runtime?: OmegaRuntime;
// 432 "With none, tool nodes re-run on resume"
readonly journal?: RuntimeJournalOptions | false;
// 446
readonly agents?: readonly AgentSpec[];
// 463-467 "Awaited for each event"
readonly onEvent?: AgentWorkflowStreamEventHandler;
// 339-358 AgentWorkflowCheckpoint
id; phase: "after_superstep"|"waiting"|"failed"|"finished"; superstep; completedNodeIds; nextNodeIds; state: JsonObject
// 794
readonly graphFingerprint?: string;
// 534 AgentWorkflowResumeOptions
readonly checkpoint: AgentWorkflowCheckpoint;
// 226 AgentWorkflowRunInput
readonly input: JsonValue | ContentPart[];
// 251
readonly signal?: AbortSignal;
// 385 AgentWorkflowStreamEventKind includes
"workflow.checkpointed"
// AgentWorkflowStreamEvent
readonly checkpoint?: AgentWorkflowCheckpoint;
```

**subagents.d.ts**
```ts
// 363-369
export declare class CommandSubagentRunner { constructor(options?: CommandSubagentRunnerOptions); run(input: SubagentRunInput): Promise<SubagentRunResult>; }
// 372-384
export declare function createShellSubagentProfile(options: { readonly id?: string; readonly name?: string; readonly runtime?: SubagentRuntimeKind; readonly command: string; readonly args?: readonly string[]; readonly cwd?: string; readonly env?: Record<string, string>; readonly timeoutMs?: number; ... }): SubagentProfile;
// 3
export type SubagentRunStatus = "succeeded" | "failed" | "timed_out" | "cancelled";
// 36-59 SubagentRunInput
task, profile, sandbox, trace?, parent?, timeoutMs?, cwd?, env?, signal?,
readonly onStdoutChunk?: (chunk: string) => void | Promise<void>;
// 70-90 SubagentRunResult
status, exitCode, stdout, stderr, timedOut, durationMs, evidence
// 318 / 322
export declare class FileSubagentSessionStore implements SubagentSessionStore { constructor(filePath: string); ... }
```

**sandbox.d.ts / types.d.ts**
```ts
// sandbox 231, 253
export declare class LocalSandbox implements Sandbox { constructor(rootOrPolicy?: string | LocalSandboxPolicy); }
// sandbox 104
export type LocalSandboxPolicy = SandboxPolicy & { ... confineShell? (@default "off") ... }
// types 1232
readonly mode: "none" | "local" | "docker" | "remote";
// types 1256
readonly root?: string;
// types 1277
readonly env?: Record<string, string>;
// types 1283
readonly inheritEnv?: boolean;
// types 1288 "copied into every command, even when inheritEnv is false"
readonly secretEnv?: string[];
```

**models.d.ts / runtime.d.ts / tools.d.ts / types.d.ts**
```ts
// models 1815
export declare function createProviderFromModel(modelSpec: string, options?: CreateProviderFromModelOptions): ModelProvider;
// models 1717 (`serverTools: false` turns off default web_search/web_fetch on anthropic:)
readonly providerDefaults?: ProviderDefaultsOptOut | false;
// models 156-159
export declare class ProviderRegistry { register(provider: ModelProvider): this; ... }
// runtime 1122; 610 / 615 OmegaRuntimeOptions
export declare class OmegaRuntime
readonly providers?: ProviderRegistry; readonly tools?: ToolRegistry;
// tools 138 / 145
export declare class ToolRegistry { constructor(options?: ToolRegistryOptions); ... }
// types 985-1003 AgentSpec
id, name, instructions, model: ModelName, temperature?, ...
// types 769-843 ModelProvider
id, supports, generate(request: ModelRequest): Promise<ModelResponse>
// types 639
ModelResponse.content: string | ContentPart[]
// types 1786
ToolAnnotations: readOnly?, destructive?, idempotent?
```

**testing.d.ts** (subpath `@future-agi/omega-core/testing` is exported)
```ts
export declare function scriptedModel(options: ScriptedModelOptions): ScriptedModel;   // id @default "scripted"; turns: ScriptedTurn[]
export declare function liveOrScripted(options: LiveOrScriptedOptions): ScriptedModel | CallBudgetedModel;
// ScriptedModel exposes requests, calls
```

## Facts the probes proved
1. **Kill and resume works as the spec needs.** Workflow: `input -> prepare -> fix(throws) -> review(agentStep) -> final`.
   - Checkpoints came out as `after_superstep` 0 (next: `prepare`), then 1 (completed `input,prepare`, next: `fix`), then `failed` 2.
   - I resumed from the JSON round-tripped `after_superstep` 1 checkpoint on a **new runner**. Result: `prepare` ran 1 time in total, `fix` ran again, the reviewer model was called 1 time, and the status was `succeeded`.
2. **Template paths:**
   - A tool node's output is a tool result `{id,name,ok,content,...}`, so use `{{nodes.prepare.content.worktree}}`.
   - An agent node's output is a run result, and its text is at `nodes.review.content`.
   - A whole-string template keeps its JSON type: object, array and number all stay typed. A mixed string becomes a string.
3. Omega **adds a `callId` field** to every tool input. A shorthand schema with `validateInput: true` still accepted it.
4. Without a journal, Omega prints the warning `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` and re-runs tool nodes. Setting `journal: false` silences it. Re-running is the behaviour we want, because every tool is idempotent.
5. **`CommandSubagentRunner` caps `result.stdout` at 65,536 chars.** The preview is about 4,000. A real Tirion stream will be longer, so the full stream must be captured through `onStdoutChunk`.
6. `LocalSandbox({mode:"local", inheritEnv:false, secretEnv:[...]})` gave the child exactly `HOME, PATH, SONAR_TOKEN, TEMP, TMP, TMPDIR` plus 2 OS or Omega internals. `FOO_SECRET` did not get through. A non-zero exit gives `status: "failed"` with the right `exitCode`.

## Small deviations from the spec layout
- Add `src/proc.ts`: one `runProcess` helper used by `git.ts`, `github.ts` and `checks.ts`. This avoids 3 copies of the same spawn code, which SonarQube would flag as duplication.
- Add `src/json.ts`: `extractJson`. Triage and the reviewer both use it.
- Shared types live in the module that owns them. There is no catch-all types file.

## Build order (small commits)
1. **Tooling.** `tsconfig.json` (`noEmit`, `allowImportingTsExtensions`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, strict). Add `typescript` as a devDependency (needs network). Add `runs/` to `.gitignore`. Add `nightshift.config.example.json`. Add `test/helpers/fakes.ts` (empty).
2. **`store.ts`, `log.ts`, `proc.ts`** and their tests.
3. **`config.ts`** and its tests.
4. **`sonar.ts`**: parsing, grouping, stable ids, client. Tests.
5. **`git.ts`, `github.ts`**: repo lock and idempotent push and PR. Tests.
6. **`tirion.ts`**: JSONL parser, prompt builder, worker. Tests.
7. **`checks.ts`**: diff guards, lint, tests. Tests.
8. **`json.ts`, `agents.ts`**: specs, prompts, triage guard, reviewer parse, skip-aware provider, provider registry. Tests.
9. **`chore-workflow.ts`**: tools, workflow, runner factory, checkpoint saver, merge decision. Tests.
10. **Pull-the-plug test**: `test/fixtures/plug-child.ts` and `test/pull-the-plug.test.ts`.
11. **`shift.ts`**: state, loop, resume, retry, rescan, signals. Tests.
12. **`report.ts`**: markdown and HTML, plus the "Good morning" prompt. Fixture ledger and tests.
13. **`cli.ts`** and README usage. A CLI arg-parsing test.

Each commit runs `node --test test/` and `npx tsc --noEmit`.

## Files and exported functions

### `src/store.ts`
```ts
export async function readJson<T>(path: string): Promise<T | undefined>
export async function writeJsonAtomic(path: string, value: unknown): Promise<void>   // mkdir -p, write <path>.<pid>.tmp, fsync, rename
export async function appendJsonLine(path: string, value: unknown): Promise<void>
```

### `src/log.ts`
```ts
export type Role = "system"|"scout"|"triage"|"fixer"|"checker"|"gatekeeper"|"sonarqube"|"reviewer"|"merger"|"reporter"
export interface LogEvent { ts: string; role: Role; event: string; chore?: string; data?: Record<string, unknown> }
export interface RunLog { line(role: Role, message: string, event?: Omit<LogEvent,"ts"|"role">): Promise<void> }
export function createRunLog(runDir: string, opts?: { echo?: boolean; now?: () => Date }): RunLog
export function formatLine(ts: Date, role: Role, message: string): string   // "2026-12-17 02:41:07  fixer      ..."
export function maskSecrets(text: string, secrets?: readonly string[]): string // env tokens, ghp_/github_pat_, x-access-token URLs, Bearer
export function formatDuration(ms: number): string  // "3m12s"
```

### `src/proc.ts`
```ts
export interface ProcResult { code: number; stdout: string; stderr: string; timedOut: boolean }
export interface ProcRunner { (cmd: string, args: readonly string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string }): Promise<ProcResult> }
export const runProcess: ProcRunner          // node:child_process spawn, no shell
export function tail(text: string, lines?: number): string   // default 60
```

### `src/config.ts`
```ts
export interface Config { target: {...}; sonar: {...}; models: {...}; tirion: {...}; shift: {...}; runsDir: string; stateDir: string; configDir: string }
export class ConfigError extends Error { readonly problems: string[] }
export function validateConfig(raw: unknown, configDir: string): Config   // collects every problem, resolves paths
export async function loadConfig(path: string): Promise<Config>
```
Validation covers:
- `autoMergeRisk` is one of the 3 risk levels.
- `githubRepo` matches `owner/name`.
- The `vendor:model` strings are valid.
- Numbers are positive.
- `lint` contains `{files}`.

### `src/sonar.ts`
```ts
export interface SonarIssue { key; rule; severity; type; message; component; file: string; line?: number; effort?: string; tags: string[] }
export interface Chore { id: string; rule: string; ruleName: string; file: string; issues: SonarIssue[]; severity: string; types: string[] }
export type GateStatus = "OK" | "ERROR" | "WARN" | "NONE" | "PENDING"
export function parseIssuesPage(json: unknown): { issues: SonarIssue[]; total: number; pageSize: number }
export function parseGateStatus(json: unknown): GateStatus
export function parseRuleName(json: unknown): string
export function isScoutable(i: SonarIssue): boolean      // no SECURITY_HOTSPOT, test/, node_modules
export function slug(text: string): string
export function choreId(rule: string, file: string): string   // sq-<rule-slug>-<file-slug>
export function groupIntoChores(issues: SonarIssue[], ruleNames: Map<string,string>, perChore: number): Chore[] // sorted by file, line; chunks after the first get -2, -3
export interface SonarClient { openIssues(branch?: string): Promise<SonarIssue[]>; prIssues(pr: number): Promise<SonarIssue[]>; ruleName(key: string): Promise<string>; gate(q: { pullRequest?: number; branch?: string }): Promise<GateStatus> }
export function createSonarClient(cfg: Config["sonar"], token: string, fetchFn?: typeof fetch): SonarClient
export async function waitForGate(client: SonarClient, pr: number, opts: { timeoutMs: number; sleep?: (ms:number)=>Promise<void>; now?: ()=>number }): Promise<GateStatus | "TIMEOUT">  // 30 s polling with backoff
```

### `src/git.ts`
```ts
export interface Git { ensureWorktree(choreId: string, attempt: number): Promise<{ path: string; branch: string }>; diffNumstat(path: string): Promise<NumstatRow[]>; diffText(path: string, maxLines: number): Promise<string>; commitAll(path: string, msg: string): Promise<string>; headSha(path: string): Promise<string>; remoteSha(branch: string): Promise<string|undefined>; push(path: string, branch: string): Promise<void>; pullBase(): Promise<void> }
export interface NumstatRow { file: string; added: number; removed: number; status: "A"|"M"|"D"|"R" }
export function parseNumstat(numstat: string, nameStatus: string): NumstatRow[]
export function createGit(repoDir: string, baseBranch: string, run?: ProcRunner): Git
```
- The branch name is `nightshift/<choreId>-a<N>`.
- `ensureWorktree` reuses an existing worktree, which makes it idempotent.

### `src/github.ts`
```ts
export class RepoLockError extends Error {}
export function assertRepo(locked: string, requested: string): void
export interface PullRequest { number: number; url: string; state: "OPEN"|"MERGED"|"CLOSED"; headRefName: string }
export interface GitHub { findPr(branch: string): Promise<PullRequest|undefined>; openPr(p: { branch; title; body }): Promise<PullRequest>; ensurePr(p): Promise<PullRequest>; label(pr: number, label: string): Promise<void>; squashMerge(pr: number): Promise<"merged"|"already_merged">; prState(pr: number): Promise<PullRequest> }
export function createGitHub(lockedRepo: string, run?: ProcRunner): GitHub   // every call passes --repo <locked>; arguments go through assertRepo
```

### `src/tirion.ts`
```ts
export interface TirionResult { status: SubagentRunStatus; exitCode: number; sessionId?: string; model?: string; finalText: string; outcome?: string; toolCalls: number; inputTokens: number; outputTokens: number; costUsd: number; evidence: string[]; durationMs: number; streamPath: string }
export function parseTirionStream(jsonl: string): Omit<TirionResult,"status"|"exitCode"|"durationMs"|"streamPath">  // tolerant: skips bad lines
export function buildFixPrompt(chore: Chore, priorFailure?: string): string
export function tirionSessionId(choreId: string, attempt: number): string   // ns-<choreId>-a<N>
export function tirionArgs(o: { worktree: string; promptFile: string; sessionId: string; mode: string; access: string; resume: boolean }): string[]
export interface TirionWorker { fix(o: { chore: Chore; attempt: number; worktree: string; workDir: string; priorFailure?: string; resume: boolean }): Promise<TirionResult> }
export function createTirionWorker(cfg: Config["tirion"], deps?: { runner?: CommandSubagentRunner; env?: NodeJS.ProcessEnv }): TirionWorker
```
- The worker builds the profile with `createShellSubagentProfile({ id:"tirion", name:"Tirion", command, args, timeoutMs })`.
- The sandbox is `new LocalSandbox({ mode:"local", root: worktree, inheritEnv:false, secretEnv:["CLIPROXY_API_KEY","SONAR_TOKEN"] })`.
- It calls `runner.run({ task, profile, sandbox, parent:{agentId:"fixer"}, onStdoutChunk })`. The chunk handler streams into `<workDir>/tirion.jsonl`, and the worker parses that file, not `stdout`.
- Evidence lines are text or tool output that mention `Vortex` or SonarQube verification.

### `src/checks.ts`
```ts
export interface CheckResult { passed: boolean; reasons: string[]; testSummary: string; lintSummary: string; files: string[]; added: number; removed: number; testTail: string; lintTail: string }
export function guardDiff(rows: NumstatRow[], choreFiles: string[], maxLines: number): string[]  // reasons; [] means ok
export function isLockfile(f: string): boolean
export function isTestFile(f: string): boolean
export function lintCommand(template: string, files: string[]): string
export async function runChecks(o: { worktree: string; rows: NumstatRow[]; choreFiles: string[]; cfg: Config; run?: ProcRunner }): Promise<CheckResult> // install, then lint, then test; skips the commands when the guard fails
```

### `src/json.ts`
```ts
export function extractJson(text: string): unknown | undefined   // from the first "{" to the last "}"
```

### `src/agents.ts`
```ts
export type Risk = "low"|"medium"|"high"
export interface TriageDecision { id: string; decision: "fix"|"skip"; risk: Risk; reason: string }
export interface TriageResult { decisions: TriageDecision[]; order: string[]; fallback: boolean }
export interface ReviewVerdict { approve: boolean; risk: Risk; summary: string; concerns: string[]; skipped?: boolean }
export const REVIEW_SKIP = "NIGHTSHIFT_REVIEW_SKIPPED"
export function triageSpec(model: string): AgentSpec
export function reviewerSpec(model: string): AgentSpec
export function reporterSpec(model: string): AgentSpec
export function triagePrompt(chores: Chore[]): string
export function reviewPrompt(o: { chore: Chore; diff: string; checks: CheckResult; gate: GateStatus }): string // the diff is trimmed to 400 lines
export function guardTriage(raw: unknown, chores: Chore[], fileExists: (f: string) => boolean): TriageResult | undefined
export function fallbackTriage(chores: Chore[], fileExists): TriageResult   // fix all as medium, oldest first
export async function runTriage(app: OmegaApp, chores: Chore[], fileExists, log: RunLog): Promise<TriageResult> // 2 tries, then the fallback, logged
export function parseReview(text: string): ReviewVerdict    // anything unparseable means approve:false
export function skipAwareProvider(inner: ModelProvider): ModelProvider  // same id; returns {content: '{"skipped":true}'} with no network when the last user message is REVIEW_SKIP
export function buildProviders(cfg: Config["models"], make?: (spec: string) => ModelProvider): ProviderRegistry  // createProviderFromModel(spec, { providerDefaults: { serverTools: false } })
```
- The triage guard forces VULNERABILITY or BLOCKER to `high`.
- It drops ids the model was not given.
- It drops chores whose file does not exist.
- It keeps chores the model omitted, as `skip` with the reason "not triaged".

### `src/chore-workflow.ts`
```ts
export type ChoreStatus = "merged"|"needs_human"|"rejected_checks"|"gate_failed"|"review_rejected"|"error"
export interface ChoreInput { choreId: string; attempt: number; chore: Chore; triageRisk: Risk; priorFailure?: string; resume: boolean }
export interface ChoreOutcome { choreId; attempt; status: ChoreStatus; pr?: { number; url }; gate?: GateStatus|"TIMEOUT"; checks: CheckResult|null; review?: ReviewVerdict; tirion: TirionResult|null; newIssues?: SonarIssue[]; startedAt; finishedAt }
export interface ChoreDeps { git: Git; github: GitHub; sonar: SonarClient; tirion: TirionWorker; checks: typeof runChecks; cfg: Config; log: RunLog; now: () => Date }
export const STEP_IDS = ["input","prepare","fix","check","publish","gate","review","merge","final"] as const
export function choreTools(deps: ChoreDeps): ToolDefinition[]       // prepare, fix, check, publish, gate, merge
export function buildChoreWorkflow(deps: ChoreDeps, reviewer: AgentSpec): AgentWorkflow  // deterministic, so the graphFingerprint is the same in every process
export function mergeDecision(o: { checksPassed: boolean; gate: string; review?: ReviewVerdict; triageRisk: Risk; autoMergeRisk: Risk }): { merge: boolean; status: ChoreStatus; why: string }
export function checkpointDir(stateDir: string, choreId: string, attempt: number): string
export function createCheckpointSaver(dir: string): (e: AgentWorkflowStreamEvent) => Promise<void>  // workflow.checkpointed -> checkpoint.json + checkpoints.jsonl
export function createChoreRunner(o: { deps: ChoreDeps; providers: ProviderRegistry; reviewer: AgentSpec; onEvent: AgentWorkflowStreamEventHandler }): AgentWorkflowRunner // new OmegaRuntime({ tools, providers }), journal:false
export async function runChore(runner, workflow, input: ChoreInput, checkpoint?: AgentWorkflowCheckpoint): Promise<ChoreOutcome>  // run() or resume(); a failed run becomes status "error"
export function stepPosition(cp: AgentWorkflowCheckpoint): { name: string; k: number }  // for "step <name>, <k> of 9"
```

How the steps are wired:
- `prepare`: `{ choreId: "{{input.choreId}}", attempt: "{{input.attempt}}" }`.
- `fix`: gets the worktree from `{{nodes.prepare.content.worktree}}`, plus `chore`, `priorFailure` and `resume` from input.
- `check` passes its result on to `publish`.
- `gate` returns `reviewPrompt`, or `REVIEW_SKIP` when checks failed or the gate is not OK.
- `review` is `agentStep("review", reviewer, { input: "{{nodes.gate.content.reviewPrompt}}" })`.
- `merge` reads `review: "{{nodes.review.content}}"` and every earlier node's content. It returns the `ChoreOutcome`.
- `final` uses `outputStep("final", { inputFrom: "nodes.merge.content" })`.

Tool behaviour:
- Each tool returns `{skipped:true, reason}` when an earlier step failed.
- Tools throw only on infrastructure errors.
- Tool input types tolerate the extra `callId` field.

### `src/shift.ts`
```ts
export interface QueueItem { choreId: string; attempt: number; chore: Chore; triage: TriageDecision; priorFailure?: string }
export interface ShiftState { shiftId; startedAt; endsAt; queue: QueueItem[]; outcomes: ChoreOutcome[]; attempts: Record<string, number>; scans: { at: string; open: number; added: number }[]; restarts: { at: string; choreId?: string; step?: string }[]; finished: boolean; baseGate?: GateStatus }
export async function loadShift(stateDir: string): Promise<ShiftState | undefined>
export async function saveShift(stateDir: string, s: ShiftState): Promise<void>
export function newShift(now: Date, hours: number): ShiftState
export function nextWork(s: ShiftState, hasCheckpoint: (id: string, a: number) => boolean): { item: QueueItem; resumeFrom: boolean } | undefined
export function retryItem(o: ChoreOutcome, item: QueueItem, maxAttempts: number): QueueItem | undefined   // gate_failed or rejected_checks only
export function mergeScan(s: ShiftState, fresh: Chore[], decisions: TriageResult): ShiftState            // dedupe by id
export function shouldStop(s: ShiftState, now: Date, maxChores: number): boolean
export interface ShiftDeps extends ChoreDeps { app: OmegaApp; sleep: (ms: number) => Promise<void>; signal: AbortSignal }
export async function startShift(deps: ShiftDeps): Promise<number>   // exit code; refuses when an unfinished shift exists
export async function resumeShift(deps: ShiftDeps): Promise<number>
export function installSignalHandlers(ctrl: AbortController, log: RunLog): void
```
- Resume logs `"process restarted, picked up again at chore X (step <name>, <k> of 9)"`.
- The idle heartbeat is logged every 10 minutes.
- At the end the shift checks the base gate, writes the report and returns 0.

### `src/report.ts`
```ts
export interface ReportFacts { hours; tried; merged; waiting; rejected; issuesBefore; issuesAfter; baseGate; costUsd; inputTokens; outputTokens; restarts; needsYou: [...]; mergedRows: [...]; failures: [...]; timeline: string[] }
export function computeFacts(s: ShiftState, timeline: string[]): ReportFacts
export function goodMorningPrompt(f: ReportFacts): string    // "use only these numbers"
export function renderMarkdown(f: ReportFacts, greeting: string): string
export function renderHtml(f: ReportFacts, greeting: string): string   // inline CSS, escaped, viewport meta
export function escapeHtml(s: string): string
export async function writeReport(o: { runDir; state; app?: OmegaApp; reporterModel; log }): Promise<void>  // writes a fixed greeting when the model fails
```

### `src/cli.ts`
```ts
export function parseArgs(argv: string[]): { command: "start"|"resume"|"status"|"report"|"scan"; configPath: string }
export async function main(argv: string[]): Promise<number>
```
- `scan` does scout and triage only, as a dry run.
- `status` prints the shift summary.
- `report` writes the report again.

## Open risks
1. **Stdout cap (proven: 65,536 chars).** Always use `onStdoutChunk` into a file. Never parse `result.stdout`.
2. **Graph fingerprint.** Resume refuses a changed graph. The workflow must be built the same way in every process, and a code change during a shift breaks resume. If that happens, log it, mark the chore `error` and re-queue it as a new attempt. Never set `allowGraphChange`.
3. **The agent step cannot skip itself.** The plan is a skip-aware provider wrapper plus the `REVIEW_SKIP` sentinel, so a skip costs no model call. Still to check in commit 8: whether a minimal `ModelResponse { content }` is enough when it does not come from `scriptedModel`. Fallback: spend 1 cheap call and ignore the result.
4. **Tool failure fails the run** (`failOnError` default true). Expected failures are returned as data. Thrown errors become an `error` outcome through the checkpoint with phase `failed`.
5. **`--resume-existing` for a session Tirion never created.** Behaviour unknown. If Tirion exits non-zero with a session error, try once more without the flag.
6. **Anthropic provider defaults** add web search and web fetch server tools. Turn them off with `providerDefaults: { serverTools: false }` (option checked).
7. **Sandbox env.** Children also get `TEMP`/`TMP` and a private `TMPDIR` that is deleted on dispose. The spec allows TMPDIR, and Tirion keeps its state under HOME. `confineShell` defaults to `"off"`, so Tirion's own sandbox applies.
8. **SonarQube PR analysis may never appear** if the target repo lacks the SonarCloud GitHub integration or CI. A timeout leads to `needs_human` with the reason "gate timeout". Sonar rate limits: paginate with backoff.
9. **Target lint command.** `npx eslint` may be missing in the Express copy. A "command not found" counts as lint skipped with a warning, not a failure. This is an assumption; tell me if lint must be required.
10. **Re-running in-flight steps.** Publish (PR exists, same SHA), merge (already merged) and prepare (worktree exists) must be strictly idempotent. Each gets a test.
11. **typescript devDependency** needs network to install. Node 26 is local but the target is 22.18: avoid APIs newer than 22.18 (for example, check before using `fs.glob`).
12. **Secrets.** `gh` and `git push` URLs may contain tokens. Every logged command goes through `maskSecrets`. Sonar uses a Bearer header and never puts the token in the URL.

## Test list (`node --test test/`, offline, fakes only)
- `store.test.ts`: atomic write leaves no tmp file; reading a missing file gives undefined; append adds a JSONL line.
- `log.test.ts`: line format and padding; events.jsonl shape; masking of a token, a `ghp_` value and an `x-access-token` URL; `formatDuration`.
- `config.test.ts`: a valid config loads and paths resolve; each bad field gives a clear message; all problems are reported at once.
- `sonar.test.ts`: page parsing; pagination through a fake fetch; hotspot, `test/` and `node_modules` are skipped; grouping by rule and file with the `issuesPerChore` limit; ids are stable across re-ordered input; gate parsing; `waitForGate` handles OK, ERROR and TIMEOUT with a fake clock.
- `git.test.ts`: numstat and name-status parsing (renames, binary `-`); the worktree command sequence through a fake runner; push is skipped when the remote SHA matches.
- `github.test.ts`: refuses another repo; every call has `--repo`; `ensurePr` reuses an existing PR; merging an already merged PR counts as success.
- `tirion.test.ts`: parses `test/fixtures/tirion-sample.jsonl` (session `sess_fd758b6233dd1592`, model, 3 tool calls, 48393/585 tokens, $0.134133, outcome `completed`, final text); skips bad lines; checks args with and without `--resume-existing`; the prompt contains the rule, each file:line and the house rules; a fake command shows the env allowlist and full-stream capture over 64 KB.
- `checks.test.ts`: lockfile, deleted test, too many lines, outside file, no change, and an allowed test file. Lint template. Commands are skipped when the guard fails. Output keeps the last 60 lines.
- `agents.test.ts`: `extractJson`; triage guard (forced high for VULNERABILITY and BLOCKER, unknown ids dropped, missing file dropped); fallback after 2 bad replies with a scripted model; `parseReview` with bad JSON means not approved; `skipAwareProvider` makes no inner call on skip.
- `chore-workflow.test.ts`: the full merge decision table; happy path with all fakes and a scripted reviewer gives `merged`; failed checks skip publish, gate, review and merge and give `rejected_checks` with no model call; gate ERROR gives `gate_failed` plus new issues; reviewer rejection labels the PR `needs-human`; a checkpoint file is written after each superstep.
- `pull-the-plug.test.ts`: a child process runs one chore with fake tools where `fix` hangs. The test polls for a `checkpoint.json` whose `completedNodeIds` includes `prepare`, then sends SIGKILL. It resumes in-process with the same workflow and `fix` succeeding. It asserts that `prepare` ran once (through a counter file) and that a `ChoreOutcome` is produced. The reviewer uses `scriptedModel`.
- `shift.test.ts`: `start` refuses when an unfinished shift exists; `nextWork` order (finished chores never re-run, a checkpoint means resume); retry for gate_failed and rejected_checks only, carrying the failure text; rescan dedupe; stop rules for time and maxChores; the resume log line; SIGTERM leaves state consistent.
- `report.test.ts`: from a fixture ledger, checks the numbers section, the needs-you links, the merged table rows, failures and restarts, and the timeline. The HTML has no external URLs in `src` or `href` and escapes content. The prompt contains only the given numbers.
- `cli.test.ts`: parsing commands and `--config`; an unknown command exits non-zero.

## Acceptance criteria
- `node --test test/` passes offline, and `npx tsc --noEmit` is clean.
- No enums, namespaces or parameter properties. Imports use `.ts`. omega-core is the only runtime dependency.
- The pull-the-plug test proves that finished steps are not repeated after a SIGKILL.
- No secret appears in `night-shift.log` or `events.jsonl` (tested).

Carry out in: Build. The commits form one dependency chain: workflow, then shift, then CLI, all built on shared types.
