import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentCaller } from "./agents.ts";
import type { ChoreOutcome, ChoreStatus } from "./chore-workflow.ts";
import { formatDuration, type RunLog } from "./log.ts";
import type { RestartRecord, ShiftState } from "./shift.ts";

export interface NeedsYouRow {
  pr: string;
  url: string;
  choreId: string;
  what: string;
  why: string;
}

export interface MergedRow {
  pr: string;
  url: string;
  what: string;
  lines: string;
  tests: string;
  gate: string;
  reviewer: string;
}

export interface FailureRow {
  at: string;
  text: string;
}

export interface ReportFacts {
  shiftId: string;
  hours: number;
  tried: number;
  attempts: number;
  merged: number;
  waiting: number;
  rejected: number;
  errors: number;
  issuesBefore: number | null;
  issuesAfter: number | null;
  baseGate: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  restarts: number;
  needsYou: NeedsYouRow[];
  mergedRows: MergedRow[];
  failures: FailureRow[];
  timeline: string[];
}

const TABLE_HEAD = ["PR", "What", "Lines", "Tests", "Gate", "Reviewer note"];

const REJECTED: ReadonlySet<ChoreStatus> = new Set(["rejected_checks", "gate_failed", "review_rejected"]);

const STATUS_WORDS: Record<ChoreStatus, string> = {
  merged: "merged",
  needs_human: "left for a human",
  rejected_checks: "rejected by the checks",
  gate_failed: "failed the SonarQube quality gate",
  review_rejected: "not approved by the reviewer",
  error: "stopped by an error",
};

function hhmm(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "--:--" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function latestPerChore(outcomes: readonly ChoreOutcome[]): ChoreOutcome[] {
  const latest = new Map<string, ChoreOutcome>();
  for (const o of outcomes) latest.set(o.choreId, o);
  return [...latest.values()];
}

function sum(outcomes: readonly ChoreOutcome[], pick: (o: ChoreOutcome) => number): number {
  return outcomes.reduce((total, o) => total + pick(o), 0);
}

/** What the chore did; ledgers written before chore kinds existed have no `what`. */
export function whatOf(o: ChoreOutcome): string {
  return o.what || `fix ${o.rule ?? "?"} in ${o.file ?? "?"}`;
}

function mergedRow(o: ChoreOutcome): MergedRow {
  return {
    pr: o.pr ? `#${o.pr.number}` : "-",
    url: o.pr?.url ?? "",
    what: whatOf(o),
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

function failureRows(state: ShiftState): FailureRow[] {
  const fromOutcomes = state.outcomes
    .filter((o) => o.status !== "merged")
    .map((o) => ({ at: o.finishedAt, text: `${o.choreId} attempt ${o.attempt} was ${STATUS_WORDS[o.status]}: ${o.why}` }));
  const fromTirion = state.outcomes
    .filter((o) => o.tirion?.status === "timed_out")
    .map((o) => ({ at: o.finishedAt, text: `Tirion timed out on ${o.choreId} attempt ${o.attempt}` }));
  const fromRestarts = state.restarts.map((r) => ({ at: r.at, text: restartText(r) }));
  const chaos = state.chaosKill;
  const fromChaos = chaos === undefined ? [] : [{ at: chaos.at, text: `Chaos test: the crew killed its own process on purpose during ${chaos.choreId} (step ${chaos.step})` }];
  return [...fromOutcomes, ...fromTirion, ...fromRestarts, ...fromChaos].sort((a, b) => a.at.localeCompare(b.at)).map((f) => ({ at: hhmm(f.at), text: f.text }));
}

export function computeFacts(state: ShiftState, timeline: readonly string[]): ReportFacts {
  const latest = latestPerChore(state.outcomes);
  const waiting = latest.filter((o) => o.status !== "merged" && o.pr !== undefined);
  const end = Date.parse(state.finishedAt ?? state.endsAt);
  return {
    shiftId: state.shiftId,
    hours: Math.round(((end - Date.parse(state.startedAt)) / 3_600_000) * 10) / 10,
    tried: latest.length,
    attempts: state.outcomes.length,
    merged: latest.filter((o) => o.status === "merged").length,
    waiting: waiting.length,
    rejected: latest.filter((o) => REJECTED.has(o.status) && o.pr === undefined).length,
    errors: latest.filter((o) => o.status === "error").length,
    issuesBefore: state.scans[0]?.open ?? null,
    issuesAfter: state.issuesAfter ?? state.scans.at(-1)?.open ?? null,
    baseGate: state.baseGate ?? "unknown",
    costUsd: Math.round(sum(state.outcomes, (o) => o.tirion?.costUsd ?? 0) * 100) / 100,
    inputTokens: sum(state.outcomes, (o) => o.tirion?.inputTokens ?? 0),
    outputTokens: sum(state.outcomes, (o) => o.tirion?.outputTokens ?? 0),
    restarts: state.restarts.length,
    needsYou: waiting.map((o) => ({ pr: `#${o.pr?.number}`, url: o.pr?.url ?? "", choreId: o.choreId, what: whatOf(o), why: o.why })),
    mergedRows: latest.filter((o) => o.status === "merged").map(mergedRow),
    failures: failureRows(state),
    timeline: [...timeline],
  };
}

function closedText(f: ReportFacts): string {
  if (f.issuesBefore === null || f.issuesAfter === null) return "unknown";
  return `${f.issuesBefore - f.issuesAfter} (${f.issuesBefore} open before, ${f.issuesAfter} now)`;
}

function numberLines(f: ReportFacts): [string, string][] {
  return [
    ["Hours on shift", String(f.hours)],
    ["Chores tried", `${f.tried} (${f.attempts} attempts)`],
    ["Merged", String(f.merged)],
    ["Waiting for you", String(f.waiting)],
    ["Rejected", String(f.rejected)],
    ["Errors", String(f.errors)],
    ["SonarQube issues closed on main", closedText(f)],
    ["Quality gate on main now", f.baseGate],
    ["Tirion cost", `$${f.costUsd.toFixed(2)}`],
    ["Tirion tokens", `${f.inputTokens} in, ${f.outputTokens} out`],
    ["Restarts", String(f.restarts)],
  ];
}

export function goodMorningPrompt(f: ReportFacts): string {
  const facts = numberLines(f).map(([k, v]) => `- ${k}: ${v}`);
  return ["Write the Good morning paragraph for this shift. Use only these facts and numbers:", ...facts].join("\n");
}

export function fallbackGreeting(f: ReportFacts): string {
  return `Good morning. The crew worked ${f.hours} hours, tried ${f.tried} chores and merged ${f.merged}. ${f.waiting} pull requests are waiting for you.`;
}

function mdCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function mdLink(label: string, url: string): string {
  return url === "" ? label : `[${label}](${url})`;
}

function orNone(lines: string[]): string[] {
  return lines.length === 0 ? ["Nothing."] : lines;
}

export function renderMarkdown(f: ReportFacts, greeting: string): string {
  const merged = f.mergedRows.map((r) => `| ${mdLink(r.pr, r.url)} | ${mdCell(r.what)} | ${r.lines} | ${mdCell(r.tests)} | ${r.gate} | ${mdCell(r.reviewer)} |`);
  return [
    `# Morning report: ${f.shiftId}`,
    ``,
    greeting,
    ``,
    `## The numbers`,
    ``,
    ...numberLines(f).map(([k, v]) => `- ${k}: ${v}`),
    ``,
    `## Needs you`,
    ``,
    ...orNone(f.needsYou.map((n) => `- ${mdLink(n.pr, n.url)} ${n.what} (${n.choreId}): ${n.why}`)),
    ``,
    `## Merged while you slept`,
    ``,
    ...(merged.length === 0 ? ["Nothing."] : [`| ${TABLE_HEAD.join(" | ")} |`, `|${"---|".repeat(TABLE_HEAD.length)}`, ...merged]),
    ``,
    `## What went wrong`,
    ``,
    ...orNone(f.failures.map((x) => `- ${x.at} ${x.text}`)),
    ``,
    `## Timeline`,
    ``,
    "```",
    ...f.timeline,
    "```",
    ``,
  ].join("\n");
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function htmlLink(label: string, url: string): string {
  return /^https:\/\//.test(url) ? `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>` : escapeHtml(label);
}

function htmlList(items: string[]): string {
  return items.length === 0 ? "<p>Nothing.</p>" : `<ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul>`;
}

const STYLE = [
  "body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:46rem;margin:0 auto;padding:1rem;color:#222;background:#fdfcf9}",
  "h1{font-size:1.4rem}h2{font-size:1.1rem;margin-top:1.6rem;border-bottom:1px solid #ddd}",
  "dl{display:grid;grid-template-columns:auto 1fr;gap:.2rem 1rem}dt{color:#666}dd{margin:0;font-weight:600}",
  ".scroll{overflow-x:auto}table{border-collapse:collapse;font-size:.9rem}td,th{border:1px solid #ddd;padding:.3rem .5rem;text-align:left}",
  "pre{white-space:pre-wrap;font-size:.8rem;background:#f3f1ec;padding:.6rem}",
].join("");

export function renderHtml(f: ReportFacts, greeting: string): string {
  const numbers = numberLines(f).map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join("");
  const rows = f.mergedRows.map((r) => `<tr><td>${htmlLink(r.pr, r.url)}</td>${[r.what, r.lines, r.tests, r.gate, r.reviewer].map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`);
  const head = TABLE_HEAD.map((h) => `<th>${h}</th>`).join("");
  const table = rows.length === 0 ? "<p>Nothing.</p>" : `<div class="scroll"><table><tr>${head}</tr>${rows.join("")}</table></div>`;
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>Morning report ${escapeHtml(f.shiftId)}</title><style>${STYLE}</style></head><body>`,
    `<h1>Morning report: ${escapeHtml(f.shiftId)}</h1>`,
    `<p>${escapeHtml(greeting)}</p>`,
    `<h2>The numbers</h2><dl>${numbers}</dl>`,
    `<h2>Needs you</h2>${htmlList(f.needsYou.map((n) => `${htmlLink(n.pr, n.url)} ${escapeHtml(n.what)} (${escapeHtml(n.choreId)}): ${escapeHtml(n.why)}`))}`,
    `<h2>Merged while you slept</h2>${table}`,
    `<h2>What went wrong</h2>${htmlList(f.failures.map((x) => `${escapeHtml(x.at)} ${escapeHtml(x.text)}`))}`,
    `<h2>Timeline</h2><pre>${escapeHtml(f.timeline.join("\n"))}</pre>`,
    "</body></html>",
    "",
  ].join("\n");
}

const KEY_LINE = /system|merger|sonarqube|reporter|triage/;

export async function readTimeline(runDir: string, max = 60): Promise<string[]> {
  try {
    const text = await readFile(join(runDir, "night-shift.log"), "utf8");
    return text
      .split("\n")
      .filter((l) => KEY_LINE.test(l.slice(21, 31)))
      .slice(-max);
  } catch {
    return [];
  }
}

export function cleanGreeting(text: string): string {
  return text.replace(/\s*[\u2014\u2013]\s*/g, ", ").trim();
}

export interface WriteReportInput {
  runDir: string;
  state: ShiftState;
  log: RunLog;
  call?: AgentCaller;
}

async function greetingFor(facts: ReportFacts, input: WriteReportInput): Promise<string> {
  if (input.call === undefined) return fallbackGreeting(facts);
  try {
    const text = cleanGreeting(await input.call("reporter", goodMorningPrompt(facts)));
    return text === "" ? fallbackGreeting(facts) : text;
  } catch (error) {
    await input.log.line("reporter", `model call failed, using a plain greeting: ${(error as Error).message}`, { event: "report.greeting_failed" });
    return fallbackGreeting(facts);
  }
}

export async function writeReport(input: WriteReportInput): Promise<void> {
  const facts = computeFacts(input.state, await readTimeline(input.runDir));
  const greeting = await greetingFor(facts, input);
  await writeFile(join(input.runDir, "MORNING-REPORT.md"), renderMarkdown(facts, greeting));
  await writeFile(join(input.runDir, "MORNING-REPORT.html"), renderHtml(facts, greeting));
  await input.log.line("reporter", `morning report written to ${join(input.runDir, "MORNING-REPORT.md")}`, { event: "report.written" });
}
