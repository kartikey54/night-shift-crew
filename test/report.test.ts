import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanGreeting, computeFacts, escapeHtml, fallbackGreeting, goodMorningPrompt, renderHtml, renderMarkdown, writeReport } from "../src/report.ts";
import { newShift, type ShiftState } from "../src/shift.ts";
import { memoryLog } from "./helpers/fake-deps.ts";
import { fakeProc } from "./helpers/fake-proc.ts";

async function ledger(): Promise<ShiftState> {
  return JSON.parse(await readFile(new URL("./fixtures/ledger.json", import.meta.url), "utf8")) as ShiftState;
}

test("computeFacts counts the shift from the ledger", async () => {
  const f = computeFacts(await ledger(), []);
  assert.equal(f.hours, 6.5);
  assert.equal(f.tried, 3);
  assert.equal(f.attempts, 4);
  assert.equal(f.merged, 2);
  assert.equal(f.waiting, 1);
  assert.equal(f.costUsd, 1);
  assert.equal(f.inputTokens, 110000);
  assert.equal(f.outputTokens, 1900);
  assert.deepEqual(f.models, ["claude-sonnet", "crewgpt"]);
  assert.equal(f.unknownModelAttempts, 1); // The failed first attempt contributes usage even without a model name.
  assert.equal(f.rateLimitWaitMs, 150000);
  assert.deepEqual(f.rateLimitPauses.map((p) => p.role), ["triage", "fixer"]);
  assert.equal(f.skipped, 3);
  assert.equal(f.restarts, 2);
  assert.deepEqual([f.issuesBefore, f.issuesAfter], [42, 36]);
});

test("the markdown report has the numbers, needs-you links, merged rows of both kinds, failures and timeline", async () => {
  const md = renderMarkdown(computeFacts(await ledger(), ["2026-12-17 05:30:00  system     shift over"]), "Good morning.");
  assert.match(md, /^# Morning report: shift-20261216-2300\n\n\*\*6h 30m on shift: 2 fixes merged, 1 waiting for you, 9 things went wrong\*\*\n\nGood morning\./);
  assert.match(md, /- SonarQube issues closed on main: 6 \(42 open before, 36 now\)/);
  assert.match(md, /- Quality gate on main now: OK/);
  assert.match(md, /- Tirion cost: \$1\.00/);
  assert.match(md, /- Tirion cost per merged PR: \$0\.50 \(total spend \/ merges\)/);
  assert.match(md, /- Tirion tokens: 110000 in, 1900 out/);
  assert.match(md, /- Tirion models reported: claude-sonnet, crewgpt, 1 attempt without a recorded model/);
  assert.match(md, /Tirion changed package\.json \(model: crewgpt\)/);
  assert.match(md, /- Rate limit pauses: 2 \(2m30s recorded wait\)/);
  assert.match(md, /- \d\d:\d\d fixer on sq-s1481-lib-response: 2m00s wait/);
  // Older needs-you outcome: the first story line comes from the rule and file.
  assert.match(md, /- \[#13\]\(https:\/\/github\.com\/kartikey54\/nightshift-express\/pull\/13\) fix javascript:S1481 in lib\/response\.js \(sq-s1481-lib-response\)  \n  reviewer risk medium is above low/);
  assert.match(md, /- \*\*2\*\* Needs a larger refactor: sq-s1128-lib-utils, sq-s1128-lib-view/);
  assert.match(md, /- \*\*1\*\* Dependency chore limit reached: dep-ms-3\.0\.0/);
  assert.match(md, /\| PR \| What \| Lines \| Tests \| Gate \| Reviewer note \|\n\|---\|---\|---\|---\|---\|---\|/);
  assert.match(md, /\| \[#12\]\(.*pull\/12\) \| fix javascript:S3504 in lib\/router\/index\.js \(4 issues\)<br>SonarQube flagged:[^\n]*<br>Tests: [^\n]* \| \+6 -6 \| tests passed: 1200 passing \| OK \|/);
  assert.match(md, /\| \[#14\]\(.*pull\/14\) \| upgrade debug 2\.6\.9 -&gt; 4\.4\.1<br>npm flagged:[^\n]*<br>Tests: [^\n]* \| \+1 -1 \| tests passed: 1200 passing \| OK \| Only the debug range changed \|/);
  assert.match(md, /- \d\d:\d\d sq-s1481-lib-response attempt 1 was rejected by the checks: checks failed; tests failed \(exit 1\)/);
  assert.match(md, /- \d\d:\d\d Retried sq-s1481-lib-response \(attempt 2\)/);
  assert.match(md, /- \d\d:\d\d Preparation stopped the crew at dep-slow-2\.0\.0: Dependency install failed \(exit 1\)/);
  assert.doesNotMatch(md.split("## What went wrong")[1], /reviewer risk medium/);
  assert.match(md, /The process restarted after 12m30s down and picked up again at sq-s1481-lib-response \(step fix\)/);
  assert.match(md, /The process restarted and picked up again with an empty queue/);
  assert.match(md, /Chaos test: the crew killed its own process on purpose during sq-s1481-lib-response \(step fix\)/);
  assert.match(md, /Tirion timed out on sq-s1481-lib-response attempt 2/);
  assert.match(md, /shift over/);
});

test("the html report is self-contained and escapes content", async () => {
  const html = renderHtml(computeFacts(await ledger(), ["2026-12-17 05:30:00  system     <script>"]), "Morning & <b>hi</b>");
  assert.ok(!/<(script|link|img)\b/i.test(html.replace(/&lt;script&gt;/g, "")));
  assert.ok(!/src=/.test(html));
  const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  const pr = (n: number) => `https://github.com/kartikey54/nightshift-express/pull/${n}`;
  assert.deepEqual(hrefs, [pr(13), pr(12), pr(14)]);
  assert.match(html, /<th>What<\/th>/);
  assert.match(html, /<td>upgrade debug 2\.6\.9 -&gt; 4\.4\.1<span class="story-note">npm flagged:/);
  assert.match(html, /<h1>6h 30m on shift: 2 fixes merged, 1 waiting for you, 9 things went wrong<\/h1>/);
  assert.match(html, /<ol class="timeline"><li><time datetime="2026-12-17T05:30:00">[^<]+<\/time><span class="pill">system<\/span><p>&lt;script&gt;/);
  assert.match(html, /<span class="pill good">OK<\/span>/);
  assert.match(html, /class="night-bar"/);
  assert.match(html, /class="tick merged"/);
  assert.match(html, /<h2>Left alone on purpose<\/h2>/);
  assert.match(html, /prefers-color-scheme:dark/);
  assert.match(html, /@media\(max-width:/);
  assert.match(html, /Morning &amp; &lt;b&gt;hi&lt;\/b&gt;/);
  assert.match(html, /Swaps var for const &lt;safely&gt;/);
  assert.match(html, /name="viewport"/);
  assert.equal(escapeHtml(`a"'`), "a&quot;&#39;");
});

test("the greeting prompt contains only the given numbers, and dashes are cleaned", async () => {
  const prompt = goodMorningPrompt(computeFacts(await ledger(), []));
  assert.match(prompt, /Use only these facts and numbers/);
  assert.match(prompt, /- Merged: 2/);
  assert.match(prompt, /- Hours on shift: 6\.5/);
  assert.equal(cleanGreeting("Good morning \u2014 all done."), "Good morning, all done.");
});

test("writeReport writes both files and falls back when the model fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-report-"));
  await writeFile(join(dir, "night-shift.log"), "2026-12-17 05:30:00  system     shift over\n2026-12-17 05:30:00  fixer      noisy\n2026-12-17 05:30:01  fixer      all models rate limited\n");
  const lines: string[] = [];
  const state = await ledger();
  await writeReport({ runDir: dir, state, log: memoryLog(lines), run: fakeProc().run, call: async () => {
    (state.rateLimitPauses ??= []).push({ at: "2026-12-17T05:30:02.000Z", role: "reporter", waitMs: 60000 });
    await appendFile(join(dir, "night-shift.log"), "2026-12-17 05:30:02  reporter   waiting on model quota\n");
    throw new Error("offline");
  } });
  const md = await readFile(join(dir, "MORNING-REPORT.md"), "utf8");
  assert.match(md, /Good morning\. The crew worked 6\.5 hours, tried 3 chores and merged 2\./);
  assert.match(md, /shift over/);
  assert.match(md, /all models rate limited/);
  assert.match(md, /waiting on model quota/);
  assert.match(md, /Rate limit pauses: 3 \(3m30s recorded wait\)/);
  assert.ok(!md.includes("noisy"));
  assert.match(await readFile(join(dir, "MORNING-REPORT.html"), "utf8"), /<!doctype html>/);
  assert.ok(lines.some((l) => l.includes("model call failed")));
});

test("legacy and in-progress ledgers do not present planned hours or an old scan as final", async () => {
  const state = await ledger();
  state.finished = false;
  const atWrapUp = computeFacts(state, []);
  assert.equal(atWrapUp.finished, true);
  assert.equal(atWrapUp.hours, 6.5);
  delete state.finishedAt;
  delete state.rateLimitPauses;
  delete state.prepareStops;
  delete state.issuesAfter;
  const facts = computeFacts(state, []);
  assert.equal(facts.finished, false);
  assert.equal(facts.hours, 5);
  assert.equal(facts.issuesAfter, null);
  assert.deepEqual(facts.rateLimitPauses, []);
  const md = renderMarkdown(facts, "Good morning.");
  assert.match(md, /5h 0m on shift so far/);
  assert.match(md, /- Skipped: 3/);
  assert.match(md, /SonarQube issues closed on main: unknown/);
  assert.match(md, /Rate limit pauses: 0/);
});

test("an earlier failed gate can leave a PR open after a later attempt changes the outcome", async () => {
  const state = await ledger();
  const earlier = state.outcomes[1];
  earlier.status = "gate_failed";
  earlier.why = "SonarQube quality gate failed";
  earlier.gate = "ERROR";
  earlier.pr = { number: 9, url: "https://github.com/example/project/pull/9" };
  const later = state.outcomes[2];
  later.gate = "TIMEOUT";
  later.why = "SonarQube quality gate is TIMEOUT";
  state.outcomes.reverse();
  const f = computeFacts(state, []);
  assert.equal(f.waiting, 2);
  assert.equal(f.tried, 3);
  assert.deepEqual(f.needsYou.map((r) => r.pr).sort((a, b) => a.localeCompare(b)), ["#13", "#9"]);
  assert.ok(f.failures.some((r) => /attempt 1 failed the SonarQube quality gate/.test(r.text)));
  assert.ok(f.failures.some((r) => /quality gate timed out on .* attempt 2/.test(r.text)));
});

test("a red baseline makes the report say plainly that main was red and nothing was attempted", async () => {
  const state = { ...newShift(new Date("2026-12-17T01:02:00Z"), 6.5), finished: true, finishedAt: "2026-12-17T01:24:00.000Z" };
  state.baseline = { at: "2026-12-17T01:23:00.000Z", status: "timed_out", testSummary: "tests timed out: 1230 passing, 60 failing", reason: "tests timed out: 1230 passing, 60 failing", testTail: "" };
  const facts = computeFacts(state, []);
  const stop = "Main was red where the crew runs tests, so nothing was attempted: tests timed out: 1230 passing, 60 failing";
  assert.equal(facts.baselineStop, stop);
  const md = renderMarkdown(facts, fallbackGreeting(facts));
  assert.ok(md.includes(`**${stop}**`));
  assert.ok(md.includes(`Good morning. ${stop}.`));
  assert.match(md, /- Tests on main at shift start: tests timed out: 1230 passing, 60 failing/);
  assert.match(md, new RegExp(`## What went wrong\n\n- \\d\\d:\\d\\d ${stop}`));
  assert.ok(goodMorningPrompt(facts).includes(`- Why no chore was attempted: ${stop}`));
  assert.ok(renderHtml(facts, "hi").includes(`<h1>${stop}</h1>`));
  state.baseline = { ...state.baseline, status: "passed", testSummary: "tests passed: 1290 passing" };
  delete state.baseline.reason;
  assert.equal(computeFacts(state, []).baselineStop, null);
  assert.match(renderMarkdown(computeFacts(state, []), "hi"), /- Tests on main at shift start: tests passed: 1290 passing/);
});

test("unsafe PR links and token-shaped text are not emitted", async () => {
  const state = await ledger();
  const waiting = state.outcomes[2];
  assert.ok(waiting.pr);
  waiting.pr.url = "javascript:alert(1)";
  waiting.why = "Bearer fake-test-token <script>";
  state.prepareStops?.push({ at: state.startedAt, choreId: waiting.choreId, error: "npm failed with ghp_fakeTestToken123" });
  const facts = computeFacts(state, []);
  for (const render of [renderMarkdown, renderHtml]) {
    const report = render(facts, "Good morning.");
    assert.doesNotMatch(report, /javascript:alert|fake-test-token|ghp_fakeTestToken123|<script>/);
    assert.match(report, /&lt;script&gt;/);
  }
});
