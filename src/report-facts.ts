import type { BaselineResult } from "./baseline.ts";
import type { ChoreOutcome, ChoreStatus } from "./chore-workflow.ts";
import { conditionText } from "./chores.ts";
import { formatDuration, maskSecrets } from "./log.ts";
import type { GateCheck } from "./gate-watch.ts";
import type { RestartRecord, ShiftState } from "./shift.ts";

type RateLimitPause = NonNullable<ShiftState["rateLimitPauses"]>[number];

interface Story {
  change: string;
  verification: string;
}

export interface NeedsYouRow extends Story {
  pr: string;
  url: string;
  choreId: string;
  what: string;
  why: string;
}

export interface MergedRow extends Story {
  pr: string;
  url: string;
  what: string;
  lines: string;
  tests: string;
  gate: string;
  reviewer: string;
}

export interface FailureRow { at: string; text: string }
export interface SkipGroup { reason: string; choreIds: string[] }

export interface ReportFacts {
  shiftId: string;
  finished: boolean;
  hours: number;
  minutes: number;
  ticks: { position: number; status: ChoreStatus; label: string }[];
  tried: number;
  attempts: number;
  merged: number;
  waiting: number;
  rejected: number;
  errors: number;
  skipped: number;
  skipGroups: SkipGroup[];
  issuesBefore: number | null;
  issuesAfter: number | null;
  baseGate: string;
  /** When the gate on main went red during the shift and whether the crew fixed it. */
  gateWatch: string;
  baselineTests: string;
  /** Set when the shift stopped before any chore because main was not green where the crew runs tests. */
  baselineStop: string | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  models: string[];
  unknownModelAttempts: number;
  rateLimitPauses: RateLimitPause[];
  rateLimitWaitMs: number;
  restarts: number;
  needsYou: NeedsYouRow[];
  mergedRows: MergedRow[];
  failures: FailureRow[];
  timeline: string[];
}

export const TABLE_HEAD = ["PR", "What", "Lines", "Tests", "Gate", "Reviewer note"];
const REJECTED: ReadonlySet<ChoreStatus> = new Set(["rejected_checks", "gate_failed", "review_rejected"]);
const FAILURE_WORDS: Partial<Record<ChoreStatus, string>> = {
  rejected_checks: "was rejected by the checks",
  gate_failed: "failed the SonarQube quality gate",
  review_rejected: "was not approved by the reviewer",
  error: "stopped with an error",
};

export function reportTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "--:--" : date.toTimeString().slice(0, 5);
}

/** Older ledgers have no `what` field. */
export function whatOf(o: ChoreOutcome): string {
  return o.what || `fix ${o.rule ?? "?"} in ${o.file ?? "?"}`;
}

function whyOf(o: ChoreOutcome): string {
  return o.error || o.why || "No reason was recorded";
}

function story(o: ChoreOutcome): Story {
  const source = o.source ?? `${o.kind === "dependency" ? "npm" : "SonarQube"} flagged: ${whatOf(o)}`;
  const summary = o.tirion?.status === "succeeded" ? o.tirion.finalText?.replace(/\s+/g, " ").trim().slice(0, 240) : undefined;
  const files = o.checks?.files ?? [];
  const change = summary ? `Tirion reported: ${summary}` : files.length ? `Tirion changed ${files.join(", ")}` : "No Tirion change summary was recorded";
  const model = o.tirion?.status === "succeeded" && o.tirion.model && o.tirion.model.toLowerCase() !== "unknown" ? ` (model: ${o.tirion.model})` : "";
  return { change: `${source}; ${change}${model}`, verification: `Tests: ${o.checks?.testSummary ?? "not recorded"} | Gate: ${o.gate ?? "not recorded"} | Reviewer: ${o.review?.summary || "no note recorded"}` };
}

function mergedRow(o: ChoreOutcome): MergedRow {
  return {
    pr: o.pr ? `#${o.pr.number}` : "-",
    url: o.pr?.url ?? "",
    what: whatOf(o),
    ...story(o),
    lines: o.checks ? `+${o.checks.added} -${o.checks.removed}` : "-",
    tests: o.checks?.testSummary ?? "-",
    gate: o.gate ?? "-",
    reviewer: o.review?.summary ?? "-",
  };
}

export function restartText(r: RestartRecord): string {
  const gap = r.downMs === undefined ? "" : ` after ${formatDuration(r.downMs)} down`;
  const where = r.choreId === undefined ? " with an empty queue" : ` at ${r.choreId} (step ${r.step ?? "?"})`;
  return `The process restarted${gap} and picked up again${where}`;
}

function attemptFailures(o: ChoreOutcome): FailureRow[] {
  const rows: FailureRow[] = [];
  const attempt = `${o.choreId} attempt ${o.attempt}`;
  if (o.attempt > 1) rows.push({ at: o.startedAt, text: `Retried ${o.choreId} (attempt ${o.attempt})` });
  const failure = FAILURE_WORDS[o.status];
  if (failure !== undefined) {
    const details = o.checks?.passed === false ? o.checks.reasons : [];
    const reason = [...new Set([whyOf(o), ...details])].join("; ");
    rows.push({ at: o.finishedAt, text: `${attempt} ${failure}: ${reason}` });
  }
  const fixStatus = o.tirion?.status;
  if (fixStatus === "timed_out") rows.push({ at: o.finishedAt, text: `Tirion timed out on ${attempt}` });
  if (fixStatus === "failed" || fixStatus === "cancelled") rows.push({ at: o.finishedAt, text: `Tirion ${fixStatus} on ${attempt} (exit ${o.tirion?.exitCode})` });
  if (o.gate === "TIMEOUT") rows.push({ at: o.finishedAt, text: `SonarQube quality gate timed out on ${attempt}` });
  return rows;
}

export function baselineStopText(baseline: BaselineResult | undefined): string | null {
  if (baseline === undefined || baseline.status === "passed") return null;
  const reason = baseline.reason ?? baseline.testSummary;
  if (baseline.status === "error") return `The crew could not test main where it runs tests, so nothing was attempted: ${reason}`;
  return `Main was red where the crew runs tests, so nothing was attempted: ${reason}`;
}

function firstRedGate(state: ShiftState): GateCheck | undefined {
  return state.baseGateChecks?.find((c) => c.status === "ERROR");
}

function redGateText(red: GateCheck): string {
  const conditions = red.failing.map(conditionText).join("; ");
  return `The quality gate on main went red at ${reportTime(red.at)}${conditions ? ` on ${conditions}` : ""}`;
}

function gateFixText(state: ShiftState): string {
  const now = state.baseGate ?? state.baseGateChecks?.at(-1)?.status ?? "unknown";
  const fixes = latestPerChore(state.outcomes).filter((o) => o.kind === "gate" && o.status === "merged");
  const prs = fixes.map((o) => (o.pr ? `#${o.pr.number}` : o.choreId)).join(", ");
  if (fixes.length > 0) return now === "OK" ? `The crew fixed it with ${prs}; the gate is OK now.` : `The crew merged ${prs}, but the gate is still ${now}.`;
  return now === "OK" ? "It went green again without a crew fix." : `The crew did not fix it; the gate is ${now}.`;
}

export function gateWatchText(state: ShiftState): string {
  const red = firstRedGate(state);
  if (red !== undefined) return `${redGateText(red)}. ${gateFixText(state)}`;
  return state.baseGateChecks?.length ? "Stayed green at every scan" : "Not watched";
}

function failureRows(state: ShiftState): FailureRow[] {
  const rows = state.outcomes.flatMap(attemptFailures);
  const red = firstRedGate(state);
  if (red !== undefined) rows.push({ at: red.at, text: redGateText(red) });
  const baselineStop = baselineStopText(state.baseline);
  if (state.baseline !== undefined && baselineStop !== null) rows.push({ at: state.baseline.at, text: baselineStop });
  for (const stop of state.prepareStops ?? []) rows.push({ at: stop.at, text: `Preparation stopped the crew at ${stop.choreId}: ${stop.error}` });
  for (const r of state.restarts) rows.push({ at: r.at, text: restartText(r) });
  const chaos = state.chaosKill;
  if (chaos !== undefined) rows.push({ at: chaos.at, text: `Chaos test: the crew killed its own process on purpose during ${chaos.choreId} (step ${chaos.step})` });
  return rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function latestPerChore(outcomes: readonly ChoreOutcome[]): ChoreOutcome[] {
  const latest = new Map<string, ChoreOutcome>();
  for (const o of outcomes) {
    if (o.attempt >= (latest.get(o.choreId)?.attempt ?? 0)) latest.set(o.choreId, o);
  }
  return [...latest.values()];
}

function groupSkips(skips: ShiftState["skipped"]): SkipGroup[] {
  const groups = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const { id, reason } of skips) {
    if (seen.has(id)) continue;
    seen.add(id);
    const label = reason.trim() || "No reason recorded";
    const ids = groups.get(label) ?? [];
    ids.push(id);
    groups.set(label, ids);
  }
  return [...groups].map(([reason, choreIds]) => ({ reason, choreIds })).sort((a, b) => b.choreIds.length - a.choreIds.length || a.reason.localeCompare(b.reason));
}

function tirionUsage(outcomes: readonly ChoreOutcome[]): Pick<ReportFacts, "costUsd" | "inputTokens" | "outputTokens" | "models" | "unknownModelAttempts"> {
  let costUsd = 0, inputTokens = 0, outputTokens = 0, unknownModelAttempts = 0;
  const models = new Set<string>();
  for (const { tirion } of outcomes) {
    if (!tirion) continue;
    costUsd += tirion.costUsd;
    inputTokens += tirion.inputTokens;
    outputTokens += tirion.outputTokens;
    const model = tirion.model?.trim();
    if (model && model.toLowerCase() !== "unknown") models.add(model);
    else unknownModelAttempts++;
  }
  return { costUsd: Math.round(costUsd * 1_000_000) / 1_000_000, inputTokens, outputTokens, models: [...models].sort((a, b) => a.localeCompare(b)), unknownModelAttempts };
}

function openPrs(outcomes: readonly ChoreOutcome[]): NeedsYouRow[] {
  const latestByPr = new Map<number, ChoreOutcome & { pr: NonNullable<ChoreOutcome["pr"]> }>();
  for (const o of outcomes) {
    if (o.pr && o.attempt >= (latestByPr.get(o.pr.number)?.attempt ?? 0)) latestByPr.set(o.pr.number, { ...o, pr: o.pr });
  }
  return [...latestByPr.values()].filter((o) => o.status !== "merged").map((o) => ({
    pr: `#${o.pr.number}`, url: o.pr.url, choreId: o.choreId, what: whatOf(o), why: whyOf(o), ...story(o),
  }));
}

function elapsedMs(state: ShiftState): number {
  const start = Date.parse(state.startedAt);
  const observed = [
    ...state.scans.map((s) => s.at), ...state.restarts.map((r) => r.at), ...state.outcomes.map((o) => o.finishedAt),
    ...(state.prepareStops ?? []).map((s) => s.at), ...(state.rateLimitPauses ?? []).map((p) => p.at),
  ];
  const end = state.finishedAt ? Date.parse(state.finishedAt) : observed.reduce((last, at) => Math.max(last, Date.parse(at) || start), start);
  return Math.max(0, end - start);
}

export function computeFacts(state: ShiftState, timeline: readonly string[]): ReportFacts {
  const latest = latestPerChore(state.outcomes);
  const needsYou = openPrs(state.outcomes);
  const waitingIds = new Set(needsYou.map((o) => o.choreId));
  const mergedRows = latest.filter((o) => o.status === "merged").map(mergedRow);
  const skipGroups = groupSkips(state.skipped);
  const elapsed = elapsedMs(state);
  const start = Date.parse(state.startedAt);
  const ticks = state.outcomes.flatMap((o) => {
    const time = Date.parse(o.finishedAt);
    if (!Number.isFinite(time)) return [];
    return [{ position: Math.min(100, Math.max(0, 100 * (time - start) / Math.max(1, elapsed))), status: o.status, label: `${reportTime(o.finishedAt)} ${o.choreId}: ${o.status}` }];
  });
  const rateLimitPauses = [...(state.rateLimitPauses ?? [])].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return {
    shiftId: state.shiftId,
    // The shift records its actual end before writing the report, then marks itself finished.
    finished: state.finished || state.finishedAt !== undefined,
    hours: Math.round(elapsed / 360_000) / 10,
    minutes: Math.round(elapsed / 60_000),
    ticks,
    tried: latest.length,
    attempts: state.outcomes.length,
    merged: mergedRows.length,
    waiting: needsYou.length,
    rejected: latest.filter((o) => REJECTED.has(o.status) && !waitingIds.has(o.choreId)).length,
    errors: latest.filter((o) => o.status === "error").length,
    skipped: skipGroups.reduce((n, group) => n + group.choreIds.length, 0),
    skipGroups,
    issuesBefore: state.scans[0]?.open ?? null,
    issuesAfter: state.issuesAfter ?? null,
    baseGate: state.baseGate ?? "unknown",
    gateWatch: gateWatchText(state),
    baselineTests: state.baseline?.testSummary ?? "not recorded",
    baselineStop: baselineStopText(state.baseline),
    ...tirionUsage(state.outcomes),
    rateLimitPauses,
    rateLimitWaitMs: rateLimitPauses.reduce((ms, pause) => ms + pause.waitMs, 0),
    restarts: state.restarts.length,
    needsYou,
    mergedRows,
    failures: failureRows(state),
    timeline: [...timeline],
  };
}

export function headline(f: ReportFacts): string {
  if (f.baselineStop !== null) return f.baselineStop;
  const duration = `${Math.floor(f.minutes / 60)}h ${f.minutes % 60}m`;
  const fixes = f.merged === 1 ? "fix" : "fixes";
  const problems = f.failures.length + f.rateLimitPauses.length;
  return `${duration} on shift${f.finished ? "" : " so far"}: ${f.merged} ${fixes} merged, ${f.waiting} waiting for you, ${problems} ${problems === 1 ? "thing" : "things"} went wrong`;
}

function closedText(f: ReportFacts): string {
  if (f.issuesBefore === null || f.issuesAfter === null) return "unknown (no before-and-after counts)";
  const delta = f.issuesBefore - f.issuesAfter;
  const net = delta < 0 ? `net increase of ${-delta}` : String(delta);
  return `${net} (${f.issuesBefore} open before, ${f.issuesAfter} now)`;
}

export function numberLines(f: ReportFacts): [string, string][] {
  return [
    [f.finished ? "Hours on shift" : "Hours on shift so far (recorded)", String(f.hours)],
    ["Chores tried", `${f.tried} (${f.attempts} attempts)`],
    ["Merged", String(f.merged)],
    ["Waiting for you", String(f.waiting)],
    ["Rejected", String(f.rejected)],
    ["Errors", String(f.errors)],
    ["Skipped", String(f.skipped)],
    ["SonarQube issues closed on main", closedText(f)],
    ["Quality gate on main now", f.baseGate],
    ["Quality gate on main during the shift", f.gateWatch],
    ["Tests on main at shift start", f.baselineTests],
    ["Restarts", String(f.restarts)],
  ];
}

export function usageLines(f: ReportFacts): [string, string][] {
  const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
  const attempt = f.unknownModelAttempts === 1 ? "attempt" : "attempts";
  const unknown = f.unknownModelAttempts ? `${f.unknownModelAttempts} ${attempt} without a recorded model` : "";
  const models = [...f.models, unknown].filter(Boolean).join(", ") || "None recorded";
  return [
    ["Tirion cost", usd.format(f.costUsd)],
    ["Tirion cost per merged PR", f.merged ? `${usd.format(f.costUsd / f.merged)} (total spend / merges)` : "Not applicable (no merges)"],
    ["Tirion tokens", `${f.inputTokens} in, ${f.outputTokens} out`],
    ["Tirion models reported", models],
    ["Rate limit pauses", `${f.rateLimitPauses.length} (${formatDuration(f.rateLimitWaitMs)} recorded wait)`],
  ];
}

export const USAGE_NOTE = "Tirion totals include all model runs recorded within each fix attempt. The ledger may only name the last model used in an attempt.";

export function pauseText(p: RateLimitPause): string {
  return `${p.role}${p.choreId ? ` on ${p.choreId}` : ""}: ${formatDuration(p.waitMs)} wait`;
}

export function safePrUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || maskSecrets(parsed.href) !== parsed.href) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

/** Replaces each em or en dash, with the whitespace around it, by a comma. */
export function reportText(text: string): string {
  const parts = maskSecrets(text).split(/[\u2014\u2013]/);
  const last = parts.length - 1;
  return parts.map((part, i) => {
    const start = i === 0 ? part : part.trimStart();
    return i === last ? start : start.trimEnd();
  }).join(", ");
}

const TIMESTAMP = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;
const TIMESTAMP_LENGTH = "2026-01-01 00:00:00".length;
const LINE_BREAK = /[\n\r\u2028\u2029]/;

/** Splits "<timestamp> <role> <message>" without a backtracking regex. */
export function timelineParts(line: string): { at: string; role: string; message: string } {
  const at = line.slice(0, TIMESTAMP_LENGTH);
  const afterAt = line.slice(TIMESTAMP_LENGTH);
  const rest = afterAt.trimStart();
  const role = /^\w+/.exec(rest)?.[0] ?? "";
  const afterRole = rest.slice(role.length);
  const message = afterRole.trimStart();
  const valid = TIMESTAMP.test(at) && rest !== afterAt && role !== "" && message !== afterRole && !LINE_BREAK.test(message);
  return valid ? { at, role, message } : { at: "", role: "", message: line };
}
