import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanGreeting, computeFacts, escapeHtml, goodMorningPrompt, renderHtml, renderMarkdown, writeReport } from "../src/report.ts";
import type { ShiftState } from "../src/shift.ts";
import { memoryLog } from "./helpers/fake-deps.ts";

async function ledger(): Promise<ShiftState> {
  return JSON.parse(await readFile(new URL("./fixtures/ledger.json", import.meta.url), "utf8")) as ShiftState;
}

test("computeFacts counts the shift from the ledger", async () => {
  const f = computeFacts(await ledger(), []);
  assert.equal(f.hours, 6.5);
  assert.equal(f.tried, 2);
  assert.equal(f.attempts, 3);
  assert.equal(f.merged, 1);
  assert.equal(f.waiting, 1);
  assert.equal(f.costUsd, 0.91);
  assert.equal(f.inputTokens, 100000);
  assert.equal(f.restarts, 1);
  assert.deepEqual([f.issuesBefore, f.issuesAfter], [42, 36]);
});

test("the markdown report has the numbers, needs-you links, merged rows, failures and timeline", async () => {
  const md = renderMarkdown(computeFacts(await ledger(), ["2026-12-17 05:30:00  system     shift over"]), "Good morning.");
  assert.match(md, /^# Morning report: shift-20261216-2300\n\nGood morning\./);
  assert.match(md, /- SonarQube issues closed on main: 6 \(42 open before, 36 now\)/);
  assert.match(md, /- Quality gate on main now: OK/);
  assert.match(md, /- Tirion cost: \$0\.91/);
  assert.match(md, /- \[#13\]\(https:\/\/github\.com\/kartikey54\/nightshift-express\/pull\/13\) sq-s1481-lib-response: reviewer risk medium is above low/);
  assert.match(md, /\| \[#12\]\(.*pull\/12\) \| javascript:S3504 \| lib\/router\/index\.js \| 4 \| \+6 -6 \| tests passed: 1200 passing \| OK \|/);
  assert.match(md, /- \d\d:\d\d sq-s1481-lib-response attempt 1 was rejected by the checks: checks failed/);
  assert.match(md, /The process restarted and picked up again at sq-s1481-lib-response \(step fix\)/);
  assert.match(md, /Tirion timed out on sq-s1481-lib-response attempt 2/);
  assert.match(md, /shift over/);
});

test("the html report is self-contained and escapes content", async () => {
  const html = renderHtml(computeFacts(await ledger(), ["<script>"]), "Morning & <b>hi</b>");
  assert.ok(!/<(script|link|img)\b/i.test(html.replace(/&lt;script&gt;/g, "")));
  assert.ok(!/src=/.test(html));
  const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs, ["https://github.com/kartikey54/nightshift-express/pull/13", "https://github.com/kartikey54/nightshift-express/pull/12"]);
  assert.match(html, /Morning &amp; &lt;b&gt;hi&lt;\/b&gt;/);
  assert.match(html, /Swaps var for const &lt;safely&gt;/);
  assert.match(html, /name="viewport"/);
  assert.equal(escapeHtml(`a"'`), "a&quot;&#39;");
});

test("the greeting prompt contains only the given numbers, and dashes are cleaned", async () => {
  const prompt = goodMorningPrompt(computeFacts(await ledger(), []));
  assert.match(prompt, /Use only these facts and numbers/);
  assert.match(prompt, /- Merged: 1/);
  assert.match(prompt, /- Hours on shift: 6\.5/);
  assert.equal(cleanGreeting("Good morning \u2014 all done."), "Good morning, all done.");
});

test("writeReport writes both files and falls back when the model fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-report-"));
  await writeFile(join(dir, "night-shift.log"), "2026-12-17 05:30:00  system     shift over\n2026-12-17 05:30:00  fixer      noisy\n");
  const lines: string[] = [];
  await writeReport({ runDir: dir, state: await ledger(), log: memoryLog(lines), call: async () => Promise.reject(new Error("offline")) });
  const md = await readFile(join(dir, "MORNING-REPORT.md"), "utf8");
  assert.match(md, /Good morning\. The crew worked 6\.5 hours, tried 2 chores and merged 1\./);
  assert.match(md, /shift over/);
  assert.ok(!md.includes("noisy"));
  assert.match(await readFile(join(dir, "MORNING-REPORT.html"), "utf8"), /<!doctype html>/);
  assert.ok(lines.some((l) => l.includes("model call failed")));
});
