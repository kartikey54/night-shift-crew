import { test } from "node:test";
import assert from "node:assert/strict";
import { scriptedModel } from "@future-agi/omega-core/testing";
import {
  createCrew,
  fallbackTriage,
  guardTriage,
  parseReview,
  REVIEW_SKIP,
  reviewPrompt,
  riskAtMost,
  runTriage,
  skipAwareProvider,
  triagePrompt,
  trimDiff,
  type AgentCaller,
} from "../src/agents.ts";
import { extractJson } from "../src/json.ts";
import type { RunLog } from "../src/log.ts";
import { sampleChore, sampleDependency, sampleIssue } from "./helpers/fixtures.ts";
import type { CheckResult } from "../src/checks.ts";

function memoryLog(): RunLog & { lines: string[] } {
  const lines: string[] = [];
  return { lines, line: async (role, message) => void lines.push(`${role}: ${message}`) };
}

const a = sampleChore({ id: "a", file: "lib/a.js", oldest: "2026-02-01" });
const b = sampleChore({ id: "b", file: "lib/b.js", severity: "BLOCKER", oldest: "2026-01-01" });
const c = sampleChore({ id: "c", file: "lib/c.js", types: ["VULNERABILITY"], oldest: "2026-03-01" });
const gone = sampleChore({ id: "gone", file: "lib/gone.js" });
const exists = (f: string) => f !== "lib/gone.js";

test("extractJson takes the first { to the last }", () => {
  assert.deepEqual(extractJson('Sure! {"a":{"b":1}} done'), { a: { b: 1 } });
  assert.equal(extractJson("no json"), undefined);
  assert.equal(extractJson("{broken"), undefined);
});

test("guardTriage forces high risk, drops unknown ids and missing files, and fills the order", () => {
  const raw = {
    decisions: [
      { id: "a", decision: "fix", risk: "low", reason: "easy" },
      { id: "b", decision: "fix", risk: "low", reason: "blocker" },
      { id: "c", decision: "fix", risk: "weird", reason: "vuln" },
      { id: "invented", decision: "fix", risk: "low", reason: "" },
      { id: "gone", decision: "fix", risk: "low", reason: "" },
    ],
    order: ["c", "invented", "a"],
  };
  const result = guardTriage(raw, [a, b, c, gone], exists);
  assert.ok(result);
  assert.deepEqual(result.decisions.map((d) => [d.id, d.decision, d.risk]), [
    ["a", "fix", "low"],
    ["b", "fix", "high"],
    ["c", "fix", "high"],
  ]);
  assert.deepEqual(result.order, ["c", "a", "b"]);
});

test("guardTriage: a major runtime upgrade is at least medium, a dev upgrade keeps its risk, a package at latest is dropped", () => {
  const runtime = sampleDependency();
  const dev = sampleDependency({ id: "dep-mocha-11.0.0", name: "mocha", section: "devDependencies" });
  const minor = sampleDependency({ id: "dep-qs-6.14.0", name: "qs", bump: "minor", current: "6.13.0", latest: "6.14.0" });
  const atLatest = sampleDependency({ id: "dep-ms-2.1.3", name: "ms", current: "2.1.3", latest: "2.1.3" });
  const ids = [runtime, dev, minor, atLatest].map((c) => c.id);
  const raw = { decisions: ids.map((id) => ({ id, decision: "fix", risk: "low", reason: "" })), order: ids };
  const result = guardTriage(raw, [runtime, dev, minor, atLatest], exists);
  assert.deepEqual(result?.decisions.map((d) => [d.id, d.risk]), [
    ["dep-debug-4.4.1", "medium"],
    ["dep-mocha-11.0.0", "low"],
    ["dep-qs-6.14.0", "low"],
  ]);
  assert.deepEqual(guardTriage({ decisions: [{ id: runtime.id, decision: "fix", risk: "high" }] }, [runtime], exists)?.decisions[0]?.risk, "high");
  assert.deepEqual(fallbackTriage([runtime, a, atLatest], exists).decisions.map((d) => [d.id, d.risk]), [
    ["a", "medium"],
    ["dep-debug-4.4.1", "medium"],
  ]);
});

test("triagePrompt lists both kinds in one list", () => {
  const prompt = triagePrompt([a, sampleDependency()]);
  assert.match(prompt, /"kind": "sonar"/);
  assert.match(prompt, /"kind": "dependency",\s+"package": "debug"/);
  assert.match(prompt, /"bump": "major"/);
});

test("guardTriage skips chores the model left out and rejects replies without decisions", () => {
  const result = guardTriage({ decisions: [] }, [a], exists);
  assert.deepEqual(result?.decisions[0], { id: "a", decision: "skip", risk: "medium", reason: "not triaged by the model" });
  assert.equal(guardTriage({ nope: 1 }, [a], exists), undefined);
});

test("fallbackTriage fixes everything as medium, oldest first, still forcing high", () => {
  const result = fallbackTriage([a, b, c, gone], exists);
  assert.deepEqual(result.order, ["b", "a", "c"]);
  assert.deepEqual(result.decisions.map((d) => d.risk), ["high", "medium", "high"]);
  assert.equal(result.fallback, true);
});

test("runTriage falls back after two unusable replies and logs it", async () => {
  let calls = 0;
  const call: AgentCaller = async () => {
    calls += 1;
    return "I think you should fix them all";
  };
  const log = memoryLog();
  const result = await runTriage(call, [a], exists, log);
  assert.equal(calls, 2);
  assert.equal(result.fallback, true);
  assert.ok(log.lines.some((l) => l.includes("falling back")));
});

test("parseReview: unparseable means not approved", () => {
  assert.deepEqual(parseReview('{"approve":true,"risk":"low","summary":"ok","concerns":[]}'), { approve: true, risk: "low", summary: "ok", concerns: [] });
  assert.equal(parseReview("looks good to me").approve, false);
  assert.equal(parseReview('{"approve":"yes"}').approve, false);
  assert.equal(parseReview('{"skipped":true}').skipped, true);
});

test("riskAtMost and trimDiff", () => {
  assert.ok(riskAtMost("low", "low"));
  assert.ok(!riskAtMost("medium", "low"));
  const diff = Array.from({ length: 500 }, (_, i) => `+${i}`).join("\n");
  assert.equal(trimDiff(diff).split("\n").length, 401);
});

test("reviewPrompt includes the issues, checks, gate and diff", () => {
  const checks: CheckResult = { passed: true, reasons: [], testSummary: "tests passed", lintSummary: "lint passed", files: ["lib/a.js"], added: 2, removed: 2, testTail: "", lintTail: "" };
  const prompt = reviewPrompt({ chore: sampleChore({ issues: [sampleIssue("I9", 7)] }), diff: "-var x\n+const x", checks, gate: "OK" });
  assert.match(prompt, /lib\/router\/index\.js:7 Unexpected var/);
  assert.match(prompt, /quality gate on the pull request: OK/);
  assert.match(prompt, /\+const x/);
});

test("skipAwareProvider answers REVIEW_SKIP locally and passes other calls through", async () => {
  const inner = scriptedModel({ id: "anthropic:x", turns: ['{"approve":true}'] });
  const wrapped = skipAwareProvider(inner);
  assert.equal(wrapped.id, "anthropic:x");
  const skip = await wrapped.generate({ messages: [{ role: "user", content: REVIEW_SKIP }] } as never);
  assert.equal(skip.content, '{"skipped":true}');
  assert.equal(inner.calls, 0);
  const real = await wrapped.generate({ messages: [{ role: "user", content: "review this" }] } as never);
  assert.equal(real.content, '{"approve":true}');
  assert.equal(inner.calls, 1);
});

test("createCrew runs agents through Omega with the configured providers", async () => {
  const models = { triage: "anthropic:t", reviewer: "anthropic:r", reporter: "anthropic:t" };
  const crew = createCrew(models, (spec) => scriptedModel({ id: spec, turns: [`reply from ${spec}`] }));
  assert.equal(await crew.call("triage", "hello"), "reply from anthropic:t");
  assert.equal(await crew.call("reviewer", REVIEW_SKIP), '{"skipped":true}');
  assert.equal(crew.reviewer.model, "anthropic:r");
});
