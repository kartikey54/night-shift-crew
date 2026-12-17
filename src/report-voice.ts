import { access } from "node:fs/promises";
import { join } from "node:path";
import type { RunLog } from "./log.ts";
import type { ProcResult, ProcRunner } from "./proc.ts";
import { reportText, type ReportFacts } from "./report-facts.ts";

export const VOICE_TEXT_FILE = "MORNING-REPORT.txt";
export const VOICE_AUDIO_FILE = "MORNING-REPORT.m4a";

const MAX_LISTED = 3;
const SAY_TIMEOUT_MS = 120_000;
const URL_PATTERN = /\bhttps?:\/\/[^\s,;)]*/gi;
const MARKUP = /[*_`#<>|[\]{}\\]/g;
const TRAILING = new Set([" ", ",", ";", ":", "."]);
const GATE_WORDS: ReadonlyMap<string, string> = new Map([["OK", "passing"], ["ERROR", "failing"], ["WARN", "warning"], ["unknown", "not known"]]);

function stripTrailing(text: string): string {
  let end = text.length;
  while (end > 0 && TRAILING.has(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

/** Plain words for reading aloud: no URLs, markup or dashes, at most `maxWords` words. */
export function spokenText(text: string, maxWords: number): string {
  const words = reportText(text).replace(URL_PATTERN, " ").replace(MARKUP, " ").split(/\s+/).filter(Boolean);
  return stripTrailing(words.slice(0, maxWords).join(" "));
}

function sentence(text: string): string {
  return `${stripTrailing(text)}.`;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function moreSentence(total: number): string[] {
  const more = total - MAX_LISTED;
  return more > 0 ? [`${count(more, "more is", "more are")} in the written report.`] : [];
}

function choreSentence(f: ReportFacts): string {
  return `The crew tried ${count(f.tried, "chore", "chores")}. ${f.merged} merged and ${f.waiting} ${f.waiting === 1 ? "is" : "are"} waiting for you.`;
}

function sonarSentence(f: ReportFacts): string {
  const gate = `The quality gate on main is ${GATE_WORDS.get(f.baseGate) ?? spokenText(f.baseGate, 3)}.`;
  if (f.issuesBefore === null || f.issuesAfter === null) return `The SonarQube issue counts are not known. ${gate}`;
  const closed = f.issuesBefore - f.issuesAfter;
  if (closed < 0) return `Open SonarQube issues went up by ${-closed}, to ${f.issuesAfter}. ${gate}`;
  return `${count(closed, "SonarQube issue", "SonarQube issues")} closed, ${f.issuesAfter} still open. ${gate}`;
}

function wrongSentences(f: ReportFacts): string[] {
  const problems = f.failures.length + f.rateLimitPauses.length;
  if (problems === 0) return ["Nothing went wrong that the crew recorded."];
  const pauses = f.rateLimitPauses.length ? [`The models paused ${count(f.rateLimitPauses.length, "time", "times")} for rate limits.`] : [];
  const top = f.failures.slice(0, MAX_LISTED).map((r) => sentence(spokenText(r.text, 16)));
  return [`${count(problems, "thing", "things")} went wrong.`, ...top, ...moreSentence(f.failures.length), ...pauses];
}

function needsSentences(f: ReportFacts): string[] {
  if (f.needsYou.length === 0) return ["Nothing needs you this morning."];
  const shown = f.needsYou.slice(0, MAX_LISTED).map((r) => sentence(`Pull request ${spokenText(r.pr, 1)} needs you, ${spokenText(r.what, 12)}. Reason, ${spokenText(r.why, 10)}`));
  return [...shown, ...moreSentence(f.needsYou.length)];
}

/** The short spoken version of the morning report, about a minute read aloud. */
export function voiceNoteText(f: ReportFacts, greeting: string): string {
  const hello = spokenText(greeting, 40) || "Good morning";
  return [sentence(hello), choreSentence(f), sonarSentence(f), ...wrongSentences(f), ...needsSentences(f), "The written report has the details."].join("\n") + "\n";
}

function sayProblem(result: ProcResult): string | undefined {
  if (result.timedOut) return "say timed out";
  if (result.code === 127) return "the say command is not available";
  return result.code === 0 ? undefined : `say failed (exit ${result.code})`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function runSay(runDir: string, run: ProcRunner): Promise<string | undefined> {
  try {
    const args = ["-f", join(runDir, VOICE_TEXT_FILE), "-o", join(runDir, VOICE_AUDIO_FILE), "--file-format=m4af"];
    const problem = sayProblem(await run("say", args, { cwd: runDir, timeoutMs: SAY_TIMEOUT_MS }));
    if (problem !== undefined) return problem;
    return (await exists(join(runDir, VOICE_AUDIO_FILE))) ? undefined : "say wrote no audio file";
  } catch (error) {
    return `say could not run: ${String(error)}`;
  }
}

/** Renders the voice note with macOS `say`. Returns the audio file name, or undefined after logging why not. */
export async function renderVoiceNote(runDir: string, run: ProcRunner, log: RunLog): Promise<string | undefined> {
  const problem = await runSay(runDir, run);
  if (problem === undefined) return VOICE_AUDIO_FILE;
  await log.line("reporter", `voice note not rendered: ${reportText(problem)}`, { event: "report.voice_skipped" });
  return undefined;
}
