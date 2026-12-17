import { test } from "node:test";
import assert from "node:assert/strict";
import { scriptedModel } from "@future-agi/omega-core/testing";
import {
  createCrew,
  fallbackTriage,
  gatewayProviderFactory,
  guardRisk,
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
  type Risk,
} from "../src/agents.ts";
import type { Chore } from "../src/chores.ts";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractJson } from "../src/json.ts";
import { createRunLog, type RunLog } from "../src/log.ts";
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

test("guardRisk table: blocker anywhere, vulnerabilities by location, mechanical test rules", () => {
  const vuln = (file: string, rule = "javascript:S5332") => sampleChore({ file, rule, types: ["VULNERABILITY"], severity: "MAJOR" });
  const cases: [string, Chore, Risk, Risk][] = [
    ["blocker in lib", sampleChore({ severity: "BLOCKER" }), "low", "high"],
    ["blocker in test", sampleChore({ file: "test/app.js", severity: "BLOCKER" }), "low", "high"],
    ["vulnerability in lib", vuln("lib/a.js"), "low", "high"],
    ["vulnerability in a lib path that mentions test", vuln("lib/test/a.js"), "low", "high"],
    ["mechanical rule in test, model low", vuln("test/app.router.js"), "low", "low"],
    ["S7773 in examples, model low", vuln("examples/auth/index.js", "javascript:S7773"), "low", "low"],
    ["S2871 in test, model low", vuln("test/res.json.js", "javascript:S2871"), "low", "low"],
    ["mechanical rule in test, model medium", vuln("test/app.js"), "medium", "medium"],
    ["mechanical rule in test, model high", vuln("test/app.js"), "high", "high"],
    ["other rule in test, model low", vuln("test/app.js", "javascript:S4423"), "low", "medium"],
    ["other rule in examples, model high", vuln("examples/a.js", "javascript:S4423"), "high", "high"],
    ["code smell anywhere keeps the model risk", sampleChore(), "low", "low"],
    ["major runtime upgrade", sampleDependency(), "low", "medium"],
    ["major dev upgrade", sampleDependency({ section: "devDependencies" }), "low", "low"],
  ];
  for (const [name, chore, model, expected] of cases) assert.equal(guardRisk(chore, model), expected, name);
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

test("runTriage works in batches of 12, keeps batch order, and falls back per batch with the raw reply logged", async () => {
  const chores = Array.from({ length: 25 }, (_, i) => sampleChore({ id: `c${String(i).padStart(2, "0")}`, file: `lib/f${i}.js`, oldest: `2026-01-${String(i + 1).padStart(2, "0")}` }));
  const budgets: (number | undefined)[] = [];
  let call = 0;
  const caller: AgentCaller = async (_id, prompt, options) => {
    call += 1;
    budgets.push(options?.maxOutputTokens);
    const ids = [...prompt.matchAll(/"id": "([^"]+)"/g)].map((m) => m[1] as string);
    if (call === 2 || call === 3) return `ghp_ABCDEFGHIJKLMNOP1234 ${"x".repeat(3000)}`;
    return JSON.stringify({ decisions: ids.map((id) => ({ id, decision: "fix", risk: "low", reason: "" })), order: [...ids].reverse() });
  };
  const dir = await mkdtemp(join(tmpdir(), "ns-triage-"));
  const result = await runTriage(caller, chores, exists, createRunLog(dir, { echo: false, secrets: [] }));
  assert.equal(call, 4);
  assert.deepEqual(budgets, [16_000, 16_000, 16_000, 16_000]);
  const ids = (from: number, to: number) => chores.slice(from, to).map((c) => c.id);
  assert.deepEqual(result.order, [...ids(0, 12).reverse(), ...ids(12, 24), ...ids(24, 25)]);
  assert.equal(result.fallback, true);
  assert.equal(result.decisions.find((d) => d.id === "c12")?.reason, "fallback: triage reply unusable");
  assert.equal(result.decisions.find((d) => d.id === "c00")?.risk, "low");
  const events = (await readFile(join(dir, "events.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  const unparsed = events.filter((e) => e.event === "triage.unparsed");
  assert.equal(unparsed.length, 2);
  assert.equal(unparsed[0].data.batch, "batch 2 of 3");
  assert.equal(unparsed[0].data.replyChars, 3025);
  assert.equal(unparsed[0].data.reply.length <= 2000, true);
  assert.ok(unparsed[0].data.reply.startsWith("*** xxx"), "the raw reply is masked");
  const text = await readFile(join(dir, "night-shift.log"), "utf8");
  assert.match(text, /triage {5}batch 2 of 3: falling back/);
  assert.ok(!text.includes("xxxx"), "the raw reply stays out of the human log");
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

test("the gateway sends a bearer token and the unprefixed model to chat completions", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), "http://localhost:8317/v1/chat/completions");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fake-secret");
    assert.equal(JSON.parse(String(init?.body)).model, "gpt-6.2-sol");
    return Response.json({ choices: [{ message: { content: "from gateway" }, finish_reason: "stop" }] });
  });
  const make = gatewayProviderFactory({ proxy: { baseUrl: "http://localhost:8317/v1", apiKeyEnv: "PROXY_KEY" } }, { PROXY_KEY: "fake-secret" });
  const crew = createCrew({ triage: "proxy:gpt-6.2-sol", reviewer: "proxy:gpt-6.2-sol", reporter: "proxy:gpt-6.2-sol" }, make);
  assert.equal(await crew.call("triage", "hello"), "from gateway");
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("Omega fallbacks stay role-specific and each transition logs once per hour", async () => {
  const models = { triage: ["anthropic:primary", "proxy:alternate"], reviewer: ["anthropic:primary", "proxy:alternate"], reporter: "proxy:alternate" };
  const lines: string[] = [];
  let now = 0;
  let calls = 0;
  const crew = createCrew(models, (id) => ({ id, supports: ["text"], async generate() {
    calls += 1;
    if (id === "anthropic:primary") throw Object.assign(new Error("HTTP 429 rate_limit_error"), { status: 429 });
    return { content: "fallback worked" };
  } }), { log: { line: async (_role, text) => void lines.push(text) }, now: () => new Date(now) });
  assert.equal(await crew.call("reviewer", REVIEW_SKIP), '{"skipped":true}');
  assert.equal(calls, 0);
  for (const role of ["triage", "triage", "reviewer"]) assert.equal(await crew.call(role, "hello"), "fallback worked");
  now += 3_600_000;
  assert.equal(await crew.call("triage", "hello"), "fallback worked");
  assert.deepEqual(lines, ["triage: primary rate limited, using alternate", "reviewer: primary rate limited, using alternate", "triage: primary rate limited, using alternate"]);
});

test("Omega retries the same call after all options are rate limited", async () => {
  const models = { triage: ["anthropic:primary", "proxy:alternate"], reviewer: "anthropic:primary", reporter: "proxy:alternate" };
  const calls: string[] = [];
  const waits: unknown[] = [];
  const crew = createCrew(models, (id) => ({ id, supports: ["text"], async generate() {
    calls.push(id);
    if (waits.length === 0) throw Object.assign(new Error(`HTTP 429 retry after ${id.startsWith("proxy") ? 25 : 2}m7s`), { status: 429 });
    return { content: "recovered" };
  } }), { pause: async (role, ms) => void waits.push([role, ms]) });
  assert.equal(await crew.call("triage", "hello"), "recovered");
  assert.deepEqual(calls, ["anthropic:primary", "proxy:alternate", "anthropic:primary"]);
  assert.deepEqual(waits, [["triage", 1_507_000]]);
});

test("createCrew runs agents through Omega with the configured providers", async () => {
  const models = { triage: "anthropic:t", reviewer: "anthropic:r", reporter: "anthropic:t" };
  const made = new Map<string, ReturnType<typeof scriptedModel>>();
  const crew = createCrew(models, (spec) => {
    const model = scriptedModel({ id: spec, turns: [`reply from ${spec}`] });
    made.set(spec, model);
    return model;
  });
  assert.equal(await crew.call("triage", "hello", { maxOutputTokens: 16_000 }), "reply from anthropic:t");
  assert.equal(made.get("anthropic:t")?.requests[0]?.maxOutputTokens, 16_000);
  assert.equal(await crew.call("reviewer", REVIEW_SKIP), '{"skipped":true}');
  assert.equal(crew.reviewer.model, "nightshift:reviewer");
});
