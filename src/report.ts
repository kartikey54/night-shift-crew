import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentCaller } from "./agents.ts";
import type { RunLog } from "./log.ts";
import { runProcess, type ProcRunner } from "./proc.ts";
import { computeFacts, headline, numberLines, pauseText, reportText, reportTime, safePrUrl, TABLE_HEAD, timelineParts, usageLines, USAGE_NOTE, type ReportFacts } from "./report-facts.ts";
import { escapeHtml, renderHtml } from "./report-html.ts";
import { renderVoiceNote, VOICE_TEXT_FILE, voiceNoteText } from "./report-voice.ts";
import type { ShiftState } from "./shift.ts";

export { computeFacts, restartText, whatOf } from "./report-facts.ts";
export type { FailureRow, MergedRow, NeedsYouRow, ReportFacts } from "./report-facts.ts";
export { escapeHtml, renderHtml } from "./report-html.ts";
export { spokenText, voiceNoteText } from "./report-voice.ts";

export function goodMorningPrompt(f: ReportFacts): string {
  const stop: [string, string][] = f.baselineStop === null ? [] : [["Why no chore was attempted", f.baselineStop]];
  const facts = [...stop, ...numberLines(f), ...usageLines(f).filter(([label]) => label !== "Tirion models reported")];
  return ["Write one short Good morning paragraph for this shift. Use only these facts and numbers:", ...facts.map(([k, v]) => `- ${k}: ${v}`)].join("\n");
}

export function fallbackGreeting(f: ReportFacts): string {
  if (f.baselineStop !== null) return `Good morning. ${f.baselineStop}.`;
  const verb = f.finished ? "worked" : "has worked";
  const prs = f.waiting === 1 ? "1 pull request is" : `${f.waiting} pull requests are`;
  return `Good morning. The crew ${verb} ${f.hours} hours, tried ${f.tried} chores and merged ${f.merged}. ${prs} waiting for you.`;
}

function mdText(text: string): string {
  return escapeHtml(reportText(text).replace(/\s+/g, " ").trim()).replace(/[\\`[\]*_|]/g, "\\$&");
}

function mdLink(label: string, url: string): string {
  const href = safePrUrl(url).replace(/\(/g, "%28").replace(/\)/g, "%29");
  return href ? `[${mdText(label)}](${href})` : mdText(label);
}

function orNone(lines: string[]): string[] {
  return lines.length === 0 ? ["Nothing recorded."] : lines;
}

function mdFacts(lines: [string, string][]): string[] {
  return lines.map(([k, v]) => `- ${k}: ${mdText(v)}`);
}

function mdMergedRows(f: ReportFacts): string[] {
  if (f.mergedRows.length === 0) return ["Nothing recorded."];
  return [
    `| ${TABLE_HEAD.join(" | ")} |`,
    `|${"---|".repeat(TABLE_HEAD.length)}`,
    ...f.mergedRows.map((r) => `| ${mdLink(r.pr, r.url)} | ${mdText(r.what)}<br>${mdText(r.change)}<br>${mdText(r.verification)} | ${[r.lines, r.tests, r.gate, r.reviewer].map(mdText).join(" | ")} |`),
  ];
}

export function renderMarkdown(f: ReportFacts, greeting: string): string {
  const needs = f.needsYou.map((n) => `- ${mdLink(n.pr, n.url)} ${mdText(n.what)} (${mdText(n.choreId)})  \n  ${mdText(n.why)}  \n  ${mdText(n.change)}  \n  ${mdText(n.verification)}`);
  const skips = f.skipGroups.map((g) => `- **${g.choreIds.length}** ${mdText(g.reason)}: ${g.choreIds.map(mdText).join(", ")}`);
  const pauses = f.rateLimitPauses.map((p) => `- ${reportTime(p.at)} ${mdText(pauseText(p))}`);
  const failures = f.failures.map((r) => `- ${reportTime(r.at)} ${mdText(r.text)}`);
  return [
    `# Morning report: ${mdText(f.shiftId)}`, "",
    `**${headline(f)}**`, "",
    mdText(greeting), "",
    "## The numbers", "", ...mdFacts(numberLines(f)), "",
    "## Cost", "", ...mdFacts(usageLines(f)), "", USAGE_NOTE, ...(pauses.length ? ["", ...pauses] : []), "",
    "## Needs you", "", ...orNone(needs), "",
    "## Merged while you slept", "", ...mdMergedRows(f), "",
    "## Left alone on purpose", "", ...orNone(skips), "",
    "## What went wrong", "", ...orNone(failures), "",
    "## Timeline", "", ...orNone(f.timeline.flatMap((line) => reportText(line).split(/\r?\n/).map((part) => `    ${part}`))), "",
  ].join("\n");
}

const KEY_ROLES = new Set(["system", "merger", "sonarqube", "reporter", "triage"]);
const KEY_MESSAGE = /\b(?:fail(?:ed|ure)?|timed out|rate[- ]limit(?:ed)?|paused|retrying)\b/i;

export async function readTimeline(runDir: string, max = 60): Promise<string[]> {
  if (max <= 0) return [];
  try {
    const text = await readFile(join(runDir, "night-shift.log"), "utf8");
    return text.split(/\r?\n/).filter((line) => {
      const { role, message } = timelineParts(line);
      return KEY_ROLES.has(role) || (role !== "" && KEY_MESSAGE.test(message));
    }).slice(-max);
  } catch {
    return [];
  }
}

export function cleanGreeting(text: string): string {
  return reportText(text).trim();
}

export interface WriteReportInput {
  runDir: string;
  state: ShiftState;
  log: RunLog;
  call?: AgentCaller;
  /** Runs macOS `say` for the voice note. */
  run?: ProcRunner;
}

async function greetingFor(facts: ReportFacts, input: WriteReportInput): Promise<string> {
  if (input.call === undefined) return fallbackGreeting(facts);
  try {
    const text = cleanGreeting(await input.call("reporter", goodMorningPrompt(facts)));
    return text === "" ? fallbackGreeting(facts) : text;
  } catch (error) {
    await input.log.line("reporter", `model call failed, using a plain greeting: ${reportText(String(error))}`, { event: "report.greeting_failed" });
    return fallbackGreeting(facts);
  }
}

export async function writeReport(input: WriteReportInput): Promise<void> {
  const greeting = await greetingFor(computeFacts(input.state, []), input);
  // The reporter may add a rate limit pause and log lines while writing the greeting.
  const facts = computeFacts(input.state, await readTimeline(input.runDir));
  await writeFile(join(input.runDir, "MORNING-REPORT.md"), renderMarkdown(facts, greeting));
  await writeFile(join(input.runDir, VOICE_TEXT_FILE), voiceNoteText(facts, greeting));
  const audio = await renderVoiceNote(input.runDir, input.run ?? runProcess, input.log);
  await writeFile(join(input.runDir, "MORNING-REPORT.html"), renderHtml(facts, greeting, audio));
  await input.log.line("reporter", `morning report written to ${reportText(join(input.runDir, "MORNING-REPORT.md"))}`, { event: "report.written" });
}
