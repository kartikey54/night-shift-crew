import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeFacts, fallbackGreeting, spokenText, voiceNoteText, writeReport } from "../src/report.ts";
import { newShift, type ShiftState } from "../src/shift.ts";
import { memoryLog } from "./helpers/fake-deps.ts";
import { fakeProc } from "./helpers/fake-proc.ts";

async function ledger(): Promise<ShiftState> {
  return JSON.parse(await readFile(new URL("./fixtures/ledger.json", import.meta.url), "utf8")) as ShiftState;
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

test("spokenText drops URLs, markup and dashes and caps the words", () => {
  assert.equal(spokenText("See **PR** #12 at https://github.com/x/y/pull/12 \u2014 `done`.", 20), "See PR 12 at , done");
  assert.equal(spokenText("one two three four", 2), "one two");
  assert.equal(spokenText("token ghp_fakeTestToken123 here", 5).includes("ghp_fakeTestToken123"), false);
});

test("the voice note tells the shift in about a minute of plain sentences", async () => {
  const facts = computeFacts(await ledger(), []);
  const text = voiceNoteText(facts, "Good morning \u2014 see https://example.com/report for **more**.");
  const lines = text.trimEnd().split("\n");
  assert.equal(lines[0], "Good morning, see for more.");
  assert.ok(lines.includes("The crew tried 3 chores. 2 merged and 1 is waiting for you."));
  assert.ok(lines.includes("6 SonarQube issues closed, 36 still open. The quality gate on main is passing."));
  assert.ok(lines.includes("9 things went wrong."));
  assert.ok(lines.includes("4 more are in the written report."));
  assert.ok(lines.includes("The models paused 2 times for rate limits."));
  assert.ok(lines.includes("Pull request 13 needs you, fix javascript:S1481 in lib/response.js. Reason, reviewer risk medium is above low."));
  const wrong = lines.indexOf("9 things went wrong.");
  assert.equal(lines.indexOf("4 more are in the written report.") - wrong, 4, "at most three failures are read out");
  assert.doesNotMatch(text, /https?:|[#*`[\]\u2014\u2013]/);
  const words = wordCount(voiceNoteText(facts, fallbackGreeting(facts)));
  assert.ok(words >= 110 && words <= 190, `${words} words is not 45 to 75 seconds`);
});

test("a quiet shift says nothing went wrong and nothing needs the reader", () => {
  const state = { ...newShift(new Date("2026-12-17T01:00:00Z"), 6), finished: true, finishedAt: "2026-12-17T07:00:00.000Z" };
  const facts = computeFacts(state, []);
  const text = voiceNoteText(facts, "");
  assert.match(text, /^Good morning\.\n/);
  assert.match(text, /The SonarQube issue counts are not known\. The quality gate on main is not known\./);
  assert.match(text, /Nothing went wrong that the crew recorded\./);
  assert.match(text, /Nothing needs you this morning\./);
  assert.equal(voiceNoteText(facts, fallbackGreeting(facts)).includes("1 pull requests"), false);
});

test("writeReport renders the voice note with say and links it from the html", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-voice-"));
  const proc = fakeProc((call) => {
    writeFileSync(call.args[3] as string, "audio");
    return undefined;
  });
  await writeReport({ runDir: dir, state: await ledger(), log: memoryLog([]), run: proc.run });
  assert.deepEqual(proc.calls.map((c) => [c.cmd, ...c.args]), [["say", "-f", join(dir, "MORNING-REPORT.txt"), "-o", join(dir, "MORNING-REPORT.m4a"), "--file-format=m4af"]]);
  assert.match(await readFile(join(dir, "MORNING-REPORT.txt"), "utf8"), /^Good morning\./);
  assert.match(await readFile(join(dir, "MORNING-REPORT.html"), "utf8"), /<audio controls preload="none" src="MORNING-REPORT\.m4a"/);
});

test("a missing or failing say logs one reporter line and the report still gets written", async () => {
  for (const [code, why] of [[127, "the say command is not available"], [1, "say failed (exit 1)"]] as const) {
    const dir = await mkdtemp(join(tmpdir(), "ns-voice-"));
    const lines: string[] = [];
    await writeReport({ runDir: dir, state: await ledger(), log: memoryLog(lines), run: fakeProc(() => ({ code })).run });
    assert.deepEqual(lines.filter((l) => l.includes("voice note")), [`reporter: voice note not rendered: ${why}`]);
    assert.match(await readFile(join(dir, "MORNING-REPORT.txt"), "utf8"), /Good morning\./);
    assert.doesNotMatch(await readFile(join(dir, "MORNING-REPORT.html"), "utf8"), /<audio/);
  }
});
