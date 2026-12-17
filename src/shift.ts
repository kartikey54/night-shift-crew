import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEventHandler } from "@future-agi/omega-core";
import { runTriage, type AgentCaller, type FileExists, type TriageDecision, type TriageResult } from "./agents.ts";
import { baselineFinishedLine, type BaselineResult } from "./baseline.ts";
import { choreWorkDir, createCheckpointSaver, stepPosition, type ChoreMachine, type ChoreOutcome } from "./chore-workflow.ts";
import type { Config } from "./config.ts";
import { Heartbeat, readLastHeartbeat } from "./heartbeat.ts";
import { formatDuration, maskSecrets, type RunLog } from "./log.ts";
import type { PauseForRateLimit, RateLimitPause } from "./rate-limit.ts";
import { CHAOS_MESSAGE, chaosDue, killSelf, type ChaosRecord } from "./chaos.ts";
import type { Chore, DependencyChore, ScoutedChore, SonarChore } from "./chores.ts";
import { gateRedLine, newGateChores, queueGateChores, type GateCheck } from "./gate-watch.ts";
import { groupIntoChores, isScoutable, type GateStatus, type SonarClient } from "./sonar.ts";
import { readJson, writeJsonAtomic } from "./store.ts";

export interface QueueItem {
  choreId: string;
  attempt: number;
  chore: Chore;
  triage: TriageDecision;
  priorFailure?: string;
}

export interface ScanRecord {
  at: string;
  open: number;
  added: number;
  fallback: boolean;
}

export interface RestartRecord {
  at: string;
  choreId?: string;
  step?: string;
  /** When the previous process last proved it was alive. */
  lastHeartbeatAt?: string;
  /** How long no process was running: restart time minus the last heartbeat. */
  downMs?: number;
}

export interface PrepareStop {
  at: string;
  error: string;
  choreId: string;
}

export interface ShiftState {
  shiftId: string;
  startedAt: string;
  endsAt: string;
  finishedAt?: string;
  queue: QueueItem[];
  outcomes: ChoreOutcome[];
  known: string[];
  skipped: TriageDecision[];
  scans: ScanRecord[];
  restarts: RestartRecord[];
  finished: boolean;
  stopReason?: string;
  baseGate?: GateStatus;
  /** The quality gate on the base branch at each scan. */
  baseGateChecks?: GateCheck[];
  issuesAfter?: number;
  chaosKill?: ChaosRecord;
  rateLimitPauses?: RateLimitPause[];
  prepareStops?: PrepareStop[];
  /** The base branch test run at shift start. Recorded once, so a restart does not run it again. */
  baseline?: BaselineResult;
}

export interface ShiftCrew {
  /** Installs and tests the base branch in a worktree under the state dir. Never throws. */
  baseline: () => Promise<BaselineResult>;
  sonar: SonarClient;
  fileExists: FileExists;
  dependencies: () => Promise<DependencyChore[]>;
  triage: AgentCaller;
  machine: ChoreMachine;
  writeReport(state: ShiftState, runDir: string): Promise<void>;
}

export interface ShiftEnv {
  cfg: Config;
  now: () => Date;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  signal: AbortSignal;
  makeLog: (runDir: string) => RunLog;
  makeCrew: (log: RunLog, pause: PauseForRateLimit) => ShiftCrew;
  say?: (text: string) => void;
  /** Kills this process for the chaos test. Defaults to SIGKILL on itself. */
  kill?: () => void;
}

const MINUTE = 60_000;
const IDLE_LOG_MS = 10 * MINUTE;
const CHAOS_CHECK_MS = 5000;
const RETRY_STATUSES = new Set(["gate_failed", "rejected_checks"]);
const PREPARE_STOP = "prepare failed for 3 chores in a row with the same error";

export function baselineStopReason(baseBranch: string): string {
  return `${baseBranch} was red where the crew runs tests, so no chore was attempted`;
}

export function shiftPath(stateDir: string): string {
  return join(stateDir, "shift.json");
}

export function runDirOf(cfg: Config, shiftId: string): string {
  return join(cfg.runsDir, shiftId);
}

export async function loadShift(stateDir: string): Promise<ShiftState | undefined> {
  return readJson<ShiftState>(shiftPath(stateDir));
}

export async function saveShift(stateDir: string, state: ShiftState): Promise<void> {
  await writeJsonAtomic(shiftPath(stateDir), state);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function shiftIdFor(now: Date): string {
  return `shift-${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
}

export function newShift(now: Date, hours: number): ShiftState {
  return {
    shiftId: shiftIdFor(now),
    startedAt: now.toISOString(),
    endsAt: new Date(now.getTime() + hours * 60 * MINUTE).toISOString(),
    queue: [],
    outcomes: [],
    known: [],
    skipped: [],
    scans: [],
    restarts: [],
    finished: false,
  };
}

function hasOutcome(state: ShiftState, item: QueueItem): boolean {
  return state.outcomes.some((o) => o.choreId === item.choreId && o.attempt === item.attempt);
}

export interface Work {
  item: QueueItem;
  resumeFrom: boolean;
}

/** The next queued chore that has no outcome yet, and whether it has a checkpoint to resume from. */
export function nextWork(state: ShiftState, hasCheckpoint: (choreId: string, attempt: number) => boolean): Work | undefined {
  const item = state.queue.find((q) => !hasOutcome(state, q));
  return item === undefined ? undefined : { item, resumeFrom: hasCheckpoint(item.choreId, item.attempt) };
}

export function failureText(outcome: ChoreOutcome): string {
  if (outcome.status === "gate_failed") {
    const issues = (outcome.newIssues ?? []).map((i) => `- ${i.file}:${i.line ?? "?"} ${i.rule} ${i.message}`);
    return ["The SonarQube quality gate failed on the pull request. New issues:", ...issues].join("\n");
  }
  const checks = outcome.checks;
  const reasons = checks?.reasons.join("; ") ?? outcome.why;
  const tail = checks?.testTail ? `\nTest output (last lines):\n${checks.testTail}` : "";
  return `The checks failed: ${reasons}${tail}`;
}

export function retryItem(outcome: ChoreOutcome, item: QueueItem, maxAttempts: number): QueueItem | undefined {
  if (!RETRY_STATUSES.has(outcome.status) || item.attempt >= maxAttempts) return undefined;
  return { ...item, attempt: item.attempt + 1, priorFailure: failureText(outcome) };
}

/** Distinct dependency chores this shift has queued or tried. */
export function dependencyChoreCount(state: ShiftState): number {
  const ids = new Set<string>();
  for (const q of state.queue) if (q.chore.kind === "dependency") ids.add(q.choreId);
  for (const o of state.outcomes) if (o.kind === "dependency") ids.add(o.choreId);
  return ids.size;
}

export function mergeScan(state: ShiftState, chores: readonly Chore[], triage: TriageResult, maxDependencyChores = Number.POSITIVE_INFINITY): void {
  const byId = new Map(chores.map((c) => [c.id, c]));
  const decisions = new Map(triage.decisions.map((d) => [d.id, d]));
  let room = maxDependencyChores - dependencyChoreCount(state);
  for (const id of triage.order) {
    const chore = byId.get(id);
    const decision = decisions.get(id);
    if (chore === undefined || decision === undefined || state.known.includes(id)) continue;
    if (chore.kind === "dependency" && room <= 0) {
      state.skipped.push({ ...decision, decision: "skip", reason: `over the limit of ${maxDependencyChores} dependency chores` });
      continue;
    }
    if (chore.kind === "dependency") room -= 1;
    state.queue.push({ choreId: id, attempt: 1, chore, triage: decision });
  }
  state.skipped.push(...triage.decisions.filter((d) => d.decision === "skip" && !state.known.includes(d.id)));
  state.known.push(...chores.map((c) => c.id).filter((id) => !state.known.includes(id)));
}

export function shouldStop(state: ShiftState, now: Date, maxChores: number): string | undefined {
  if (now.getTime() >= Date.parse(state.endsAt)) return "shift time is up";
  if (state.outcomes.length >= maxChores) return `reached ${maxChores} chores`;
  return undefined;
}

export interface ScoutResult {
  chores: SonarChore[];
  open: number;
}

export async function scout(sonar: SonarClient, cfg: Config): Promise<ScoutResult> {
  const issues = await sonar.openIssues(cfg.target.baseBranch);
  const rules = [...new Set(issues.map((i) => i.rule))];
  const names = new Map<string, string>();
  for (const rule of rules) names.set(rule, await sonar.ruleName(rule));
  return { chores: groupIntoChores(issues, names, cfg.shift.issuesPerChore), open: issues.filter(isScoutable).length };
}

function prepareError(outcome: ChoreOutcome): string | undefined {
  if (outcome.status !== "error" || !outcome.error?.startsWith("prepare: ")) return undefined;
  return maskSecrets(outcome.error.replaceAll(outcome.choreId, "<chore>").replace(/\s+/g, " ").trim());
}

class Shift {
  readonly env: ShiftEnv;
  readonly state: ShiftState;
  readonly log: RunLog;
  readonly crew: ShiftCrew;
  readonly runDir: string;
  readonly heartbeat: Heartbeat;
  private lastScanAt = 0;
  private readonly checkpointFiles = new Set<string>();

  constructor(env: ShiftEnv, state: ShiftState) {
    this.env = env;
    this.state = state;
    this.runDir = runDirOf(env.cfg, state.shiftId);
    this.log = env.makeLog(this.runDir);
    this.crew = env.makeCrew(this.log, (role, ms, choreId) => this.pause(role, ms, choreId));
    this.heartbeat = new Heartbeat({ runDir: this.runDir, stateDir: env.cfg.stateDir, log: this.log, now: env.now });
    const last = state.scans.at(-1);
    this.lastScanAt = last === undefined ? 0 : Date.parse(last.at);
  }

  save(): Promise<void> {
    return saveShift(this.env.cfg.stateDir, this.state);
  }

  async pause(role: RateLimitPause["role"], waitMs: number, choreId = this.heartbeat.current()?.choreId): Promise<void> {
    this.env.signal.throwIfAborted();
    const record: RateLimitPause = { at: this.env.now().toISOString(), role, waitMs, ...(choreId === undefined ? {} : { choreId }) };
    (this.state.rateLimitPauses ??= []).push(record);
    await this.save();
    await this.log.line(role, `all models rate limited, pausing ${Math.ceil(waitMs / MINUTE)} min`, { event: "model.paused", ...(choreId === undefined ? {} : { chore: choreId }), data: { waitMs } });
    await this.heartbeat.beat();
    await this.env.sleep(waitMs, this.env.signal);
    this.env.signal.throwIfAborted();
  }

  workDir(item: { choreId: string; attempt: number }): string {
    return choreWorkDir(this.env.cfg.stateDir, item.choreId, item.attempt);
  }

  async checkpointOf(item: { choreId: string; attempt: number }): Promise<AgentWorkflowCheckpoint | undefined> {
    return readJson<AgentWorkflowCheckpoint>(join(this.workDir(item), "checkpoint.json"));
  }

  async outdated(): Promise<DependencyChore[]> {
    try {
      return await this.crew.dependencies();
    } catch (error) {
      await this.log.line("scout", `npm outdated failed, no dependency chores this scan: ${(error as Error).message}`, { event: "scan.outdated_failed" });
      return [];
    }
  }

  async scan(): Promise<void> {
    const found = await scout(this.crew.sonar, this.env.cfg);
    const upgrades = await this.outdated();
    const all: ScoutedChore[] = [...found.chores, ...upgrades];
    const fresh = all.filter((c) => !this.state.known.includes(c.id));
    const triage = await runTriage(this.crew.triage, fresh, this.crew.fileExists, this.log);
    const before = this.state.queue.length;
    mergeScan(this.state, fresh, triage, this.env.cfg.shift.maxDependencyChores);
    await this.watchGate();
    const added = this.state.queue.length - before;
    const at = this.env.now();
    this.lastScanAt = at.getTime();
    this.state.scans.push({ at: at.toISOString(), open: found.open, added, fallback: triage.fallback });
    await this.save();
    const counts = `${found.open} open issues in ${found.chores.length} Sonar chores, ${upgrades.length} outdated packages`;
    await this.log.line("scout", `${counts}, ${fresh.length} new, ${added} queued`, { event: "scan.finished", data: { open: found.open, outdated: upgrades.length, added } });
  }

  /** Checks the quality gate on the base branch. When it is red, queues one gate chore per new failing metric at the front. */
  async watchGate(): Promise<void> {
    const branch = this.env.cfg.target.baseBranch;
    try {
      const report = await this.crew.sonar.gateReport({ branch });
      (this.state.baseGateChecks ??= []).push({ at: this.env.now().toISOString(), status: report.status, failing: report.failing });
      if (report.status !== "ERROR") return;
      await this.log.line("sonarqube", gateRedLine(branch, report.failing), { event: "gate.base_red", data: { failing: report.failing } });
      const queued = queueGateChores(this.state, await newGateChores(this.crew.sonar, branch, report.failing, this.state.known));
      if (queued > 0) await this.log.line("scout", `queued ${queued} gate chore(s) at the front of the queue`, { event: "gate.queued", data: { queued } });
    } catch (error) {
      await this.log.line("sonarqube", `quality gate check on ${branch} failed: ${maskSecrets((error as Error).message)}`, { event: "gate.base_error" });
    }
  }

  rescanDue(): boolean {
    return this.env.now().getTime() - this.lastScanAt >= this.env.cfg.shift.rescanMinutes * MINUTE;
  }

  async idle(): Promise<void> {
    const nextScan = this.lastScanAt + this.env.cfg.shift.rescanMinutes * MINUTE;
    const until = Math.min(nextScan, Date.parse(this.state.endsAt));
    const minutes = Math.max(0, Math.ceil((nextScan - this.env.now().getTime()) / MINUTE));
    await this.log.line("system", `nothing to do, SonarQube rescan in ${minutes} min`, { event: "idle" });
    const wait = Math.max(1000, Math.min(IDLE_LOG_MS, until - this.env.now().getTime()));
    await this.env.sleep(wait, this.env.signal);
  }

  async runWork(work: Work): Promise<boolean> {
    const { item } = work;
    const checkpoint = work.resumeFrom ? await this.checkpointOf(item) : undefined;
    const input = { choreId: item.choreId, attempt: item.attempt, chore: item.chore, triageRisk: item.triage.risk, ...(item.priorFailure ? { priorFailure: item.priorFailure } : {}) };
    const saveCheckpoint = createCheckpointSaver(this.workDir(item));
    const onEvent: AgentWorkflowStreamEventHandler = async (event) => {
      await saveCheckpoint(event);
      if (event.kind === "workflow.step.started" && event.nodeId !== undefined) {
        this.heartbeat.setActivity(item.choreId, event.nodeId);
        await this.checkChaos();
      }
    };
    const options = { onEvent, signal: this.env.signal, ...(checkpoint ? { checkpoint } : {}) };
    const outcome = await this.crew.machine.run(input, options).finally(() => this.heartbeat.clearActivity());
    if (outcome === undefined) return false;
    if (await this.stopOnPrepareError(item, outcome)) return false;
    await this.record(item, outcome);
    return true;
  }

  async stopOnPrepareError(item: QueueItem, outcome: ChoreOutcome): Promise<boolean> {
    const error = prepareError(outcome);
    if (error === undefined || this.state.outcomes.length < 2) return false;
    const recent = this.state.outcomes.slice(-2);
    if (new Set([...recent.map((o) => o.choreId), item.choreId]).size !== 3 || !recent.every((o) => prepareError(o) === error)) return false;
    (this.state.prepareStops ??= []).push({ at: this.env.now().toISOString(), error, choreId: item.choreId });
    this.state.stopReason = PREPARE_STOP;
    // A failed workflow checkpoint may be terminal. Prepare is safe to start again.
    await rm(join(this.workDir(item), "checkpoint.json"), { force: true });
    await this.save();
    await this.log.line("system", `${this.state.stopReason}: ${error}. Stopping for supervisor restart; remaining queue preserved.`, { event: "shift.prepare_stop", chore: item.choreId });
    return true;
  }

  async record(item: QueueItem, outcome: ChoreOutcome): Promise<void> {
    this.state.outcomes.push(outcome);
    this.state.queue = this.state.queue.filter((q) => q !== item && !(q.choreId === item.choreId && q.attempt === item.attempt));
    const retry = retryItem(outcome, item, this.env.cfg.shift.maxAttempts);
    if (retry !== undefined) this.state.queue.push(retry);
    await this.save();
    const next = retry === undefined ? "" : `, queued attempt ${retry.attempt}`;
    await this.log.line("system", `${item.choreId}: ${outcome.status.replace("_", " ")} (${outcome.why})${next}`, { event: "chore.finished", chore: item.choreId, data: { status: outcome.status, attempt: item.attempt } });
  }

  async loop(): Promise<number> {
    if (this.state.stopReason === PREPARE_STOP) delete this.state.stopReason;
    await this.heartbeat.start();
    const chaosTimer = this.env.cfg.shift.chaosKillAfterMinutes === null ? undefined : setInterval(() => void this.checkChaos(), CHAOS_CHECK_MS);
    chaosTimer?.unref();
    try {
      try {
        const lastPause = this.state.rateLimitPauses?.at(-1);
        if (lastPause !== undefined) {
          const remaining = Date.parse(lastPause.at) + lastPause.waitMs - this.env.now().getTime();
          if (remaining > 0) await this.env.sleep(remaining, this.env.signal);
        }
        if (await this.baselineGreen()) await this.work();
      } catch (error) {
        if (!this.env.signal.aborted) throw error;
      }
      if (this.state.stopReason === PREPARE_STOP) return 1;
      await this.finish();
      return 0;
    } finally {
      this.heartbeat.stop();
      if (chaosTimer !== undefined) clearInterval(chaosTimer);
    }
  }

  /**
   * Tests the base branch once per shift, before any chore. Shifts that already ran chores before the
   * baseline existed are not checked. A red or timed out baseline ends the shift.
   */
  async baselineGreen(): Promise<boolean> {
    const base = this.env.cfg.target.baseBranch;
    if (this.state.baseline === undefined && this.state.outcomes.length === 0) {
      await this.log.line("checker", `testing ${base} where the crew runs tests: ${this.env.cfg.target.test}`, { event: "baseline.started" });
      this.heartbeat.setActivity("baseline", "test");
      const baseline = await this.crew.baseline().finally(() => this.heartbeat.clearActivity());
      this.state.baseline = baseline;
      await this.save();
      const finished = baselineFinishedLine(base, baseline);
      await this.log.line("checker", finished.message, { event: "baseline.finished", data: finished.data });
    }
    const baseline = this.state.baseline;
    if (baseline === undefined || baseline.status === "passed") return true;
    this.state.stopReason = baselineStopReason(base);
    await this.save();
    const reason = baseline.reason ?? baseline.testSummary;
    await this.log.line("system", `${this.state.stopReason}: ${reason}`, { event: "baseline.failed", data: { status: baseline.status, reason, testTail: baseline.testTail } });
    return false;
  }

  /** The chaos test: once per shift, record the kill in shift.json first, then SIGKILL this process. */
  async checkChaos(): Promise<void> {
    const activity = this.heartbeat.current();
    const facts = { killAfterMinutes: this.env.cfg.shift.chaosKillAfterMinutes, shiftStartedAt: this.state.startedAt, now: this.env.now(), alreadyKilled: this.state.chaosKill !== undefined, step: activity?.step };
    if (activity === undefined || !chaosDue(facts)) return;
    this.state.chaosKill = { at: facts.now.toISOString(), choreId: activity.choreId, step: activity.step };
    await this.log.line("system", CHAOS_MESSAGE, { event: "chaos.kill", chore: activity.choreId, data: { step: activity.step } });
    await this.save();
    (this.env.kill ?? killSelf)();
  }

  async work(): Promise<void> {
    while (!this.env.signal.aborted) {
      const stop = shouldStop(this.state, this.env.now(), this.env.cfg.shift.maxChores);
      if (stop !== undefined) {
        this.state.stopReason = stop;
        return;
      }
      if (this.rescanDue()) await this.scan();
      const work = nextWork(this.state, (id, attempt) => this.hasCheckpointFile(id, attempt));
      if (work === undefined) {
        await this.idle();
      } else if (await this.runWork(work)) {
        await this.env.sleep(this.env.cfg.shift.pauseBetweenChoresSeconds * 1000, this.env.signal);
      } else {
        return;
      }
    }
  }

  hasCheckpointFile(choreId: string, attempt: number): boolean {
    return this.checkpointFiles.has(`${choreId}#${attempt}`);
  }

  async indexCheckpoints(): Promise<void> {
    for (const item of this.state.queue) {
      if ((await this.checkpointOf(item)) !== undefined) this.checkpointFiles.add(`${item.choreId}#${item.attempt}`);
    }
  }

  async finish(): Promise<void> {
    if (this.env.signal.aborted) {
      await this.save();
      await this.log.line("system", "stopping on signal, state saved; run resume to continue", { event: "shift.stopped" });
      return;
    }
    try {
      this.state.baseGate = await this.crew.sonar.gate({ branch: this.env.cfg.target.baseBranch });
      this.state.issuesAfter = (await scout(this.crew.sonar, this.env.cfg)).open;
    } catch (error) {
      await this.log.line("sonarqube", `final SonarQube check failed: ${(error as Error).message}`, { event: "final.error" });
    }
    this.state.finishedAt ??= this.env.now().toISOString();
    await this.save();
    await this.log.line("system", `shift over: ${this.state.stopReason ?? "done"}. Quality gate on ${this.env.cfg.target.baseBranch} is ${this.state.baseGate ?? "unknown"}`, { event: "shift.finished" });
    await this.crew.writeReport(this.state, this.runDir);
    this.state.finished = true;
    await this.save();
  }
}

function say(env: ShiftEnv, text: string): void {
  (env.say ?? ((t: string) => process.stdout.write(`${t}\n`)))(text);
}

export async function startShift(env: ShiftEnv): Promise<number> {
  const existing = await loadShift(env.cfg.stateDir);
  if (existing !== undefined && !existing.finished) {
    say(env, `An unfinished shift exists (${existing.shiftId}). Run "node src/cli.ts resume" to continue it.`);
    return 1;
  }
  const shift = new Shift(env, newShift(env.now(), env.cfg.shift.hours));
  await shift.save();
  await shift.log.line("system", `shift ${shift.state.shiftId} started, ends at ${shift.state.endsAt}`, { event: "shift.started" });
  await shift.log.line("system", `Tirion permission mode: ${env.cfg.tirion.permissionMode}`, { event: "shift.permission_mode" });
  return shift.loop();
}

export async function resumeShift(env: ShiftEnv): Promise<number> {
  const state = await loadShift(env.cfg.stateDir);
  if (state === undefined || state.finished) {
    say(env, 'No unfinished shift to resume. Run "node src/cli.ts start".');
    return 1;
  }
  const shift = new Shift(env, state);
  await shift.indexCheckpoints();
  const work = nextWork(state, (id, attempt) => shift.hasCheckpointFile(id, attempt));
  const now = env.now();
  const restart: RestartRecord = { at: now.toISOString() };
  const lastBeat = await readLastHeartbeat(env.cfg.stateDir);
  if (lastBeat !== undefined) {
    restart.lastHeartbeatAt = lastBeat.toISOString();
    restart.downMs = Math.max(0, now.getTime() - lastBeat.getTime());
  }
  let where = "with an empty queue";
  if (work !== undefined) {
    const cp = work.resumeFrom ? await shift.checkpointOf(work.item) : undefined;
    const pos = cp === undefined ? { name: "prepare", k: 2 } : stepPosition(cp);
    restart.choreId = work.item.choreId;
    restart.step = pos.name;
    where = `at chore ${work.item.choreId} (step ${pos.name}, ${pos.k} of 9)`;
  }
  state.restarts.push(restart);
  await shift.save();
  const message = `process restarted after ${downText(restart.downMs)} down, picked up again ${where}; finished steps are not repeated`;
  await shift.log.line("system", message, { event: "shift.resumed", ...(restart.choreId ? { chore: restart.choreId } : {}), data: { downMs: restart.downMs ?? null } });
  return shift.loop();
}

export function downText(downMs: number | undefined): string {
  return downMs === undefined ? "an unknown time" : formatDuration(downMs);
}

/** What a supervisor calls: resume the unfinished shift if there is one, otherwise start a new one. */
export async function runShift(env: ShiftEnv): Promise<number> {
  const existing = await loadShift(env.cfg.stateDir);
  return existing !== undefined && !existing.finished ? resumeShift(env) : startShift(env);
}

export function installSignalHandlers(controller: AbortController, log: (text: string) => void): void {
  const stop = (signal: NodeJS.Signals) => {
    log(`received ${signal}, finishing the current write and stopping`);
    controller.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}
