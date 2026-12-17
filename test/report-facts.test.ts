import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChoreOutcome } from "../src/chore-workflow.ts";
import { gateWatchText, reportText, reportTime, timelineParts } from "../src/report-facts.ts";
import { newShift } from "../src/shift.ts";

test("gateWatchText says when the gate on main went red and whether the crew fixed it", () => {
  const state = newShift(new Date("2026-12-17T10:22:00Z"), 8);
  assert.equal(gateWatchText(state), "Not watched");
  state.baseGateChecks = [{ at: "2026-12-17T10:22:00Z", status: "OK", failing: [] }];
  assert.equal(gateWatchText(state), "Stayed green at every scan");
  const redAt = "2026-12-17T12:01:00Z";
  state.baseGateChecks.push({ at: redAt, status: "ERROR", failing: [{ metric: "new_duplicated_lines_density", comparator: "GT", threshold: "3", actual: "4.2" }] });
  state.baseGate = "ERROR";
  const red = `The quality gate on main went red at ${reportTime(redAt)} on new_duplicated_lines_density 4.2 (threshold 3).`;
  assert.equal(gateWatchText(state), `${red} The crew did not fix it; the gate is ERROR.`);
  const fix: ChoreOutcome = { choreId: "gate-main-new_duplicated_lines_density", attempt: 1, kind: "gate", what: "fix the gate", status: "merged", why: "ok", checks: null, tirion: null, startedAt: redAt, finishedAt: redAt, pr: { number: 31, url: "https://github.com/o/r/pull/31" } };
  state.outcomes = [fix];
  state.baseGate = "OK";
  assert.equal(gateWatchText(state), `${red} The crew fixed it with #31; the gate is OK now.`);
});

test("reportText turns dashes and the whitespace around them into commas", () => {
  assert.equal(reportText("fixed \u2014 merged"), "fixed, merged");
  assert.equal(reportText("a\u2013b"), "a, b");
  assert.equal(reportText("a \u2014 \u2014 b"), "a, , b");
  assert.equal(reportText(" \u2014start and end\u2013 "), ", start and end, ");
  assert.equal(reportText("  no dash  "), "  no dash  ");
});

test("reportText stays fast on long whitespace without a dash", () => {
  const started = Date.now();
  assert.equal(reportText(`a${" ".repeat(100_000)}b`).length, 100_002);
  assert.ok(Date.now() - started < 1000);
});

test("timelineParts splits timestamp, role and message", () => {
  assert.deepEqual(timelineParts("2026-12-17 01:02:03 sonarqube  found 3 issues"), { at: "2026-12-17 01:02:03", role: "sonarqube", message: "found 3 issues" });
  assert.deepEqual(timelineParts("2026-12-17 01:02:03\tsystem\t"), { at: "2026-12-17 01:02:03", role: "system", message: "" });
});

test("timelineParts keeps lines that do not match as the message", () => {
  for (const line of [
    "not a timeline line",
    "2026-12-17 01:02:03 system",
    "2026-12-17 01:02:03system go",
    "2026-12-17 01:02:03 sys-tem go",
    "2026-12-17 01:02:03 system go\nmore",
    "2026-12-17T01:02:03 system go",
    "",
  ]) assert.deepEqual(timelineParts(line), { at: "", role: "", message: line });
});

test("timelineParts stays fast on long whitespace runs", () => {
  const line = `2026-12-17 01:02:03 a${" ".repeat(100_000)}`;
  const started = Date.now();
  assert.equal(timelineParts(line).role, "a");
  assert.equal(timelineParts(`${line}\n`).message, "");
  assert.ok(Date.now() - started < 1000);
});
