import { test } from "node:test";
import assert from "node:assert/strict";
import { reportText, timelineParts } from "../src/report-facts.ts";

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
