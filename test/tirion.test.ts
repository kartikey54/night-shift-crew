import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import type { SubagentRunInput, SubagentRunResult } from "@future-agi/omega-core";
import type { TirionConfig } from "../src/config.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFixPrompt, createTirionWorker, parseTirionStream, tirionArgs, tirionSessionId, type FixRequest } from "../src/tirion.ts";
import { sampleChore, sampleDependency, sampleGateChore, sampleIssue } from "./helpers/fixtures.ts";

const INSTALL = "npm install --no-audit --no-fund --no-package-lock --silent";
const TEST = "npm test -- --exit";

const samplePath = new URL("./fixtures/tirion-sample.jsonl", import.meta.url).pathname;
const fakeTirion = new URL("./fixtures/fake-tirion.mjs", import.meta.url).pathname;

test("parseTirionStream reads the recorded sample", async () => {
  const facts = parseTirionStream(await readFile(samplePath, "utf8"));
  assert.equal(facts.sessionId, "sess_fd758b6233dd1592");
  assert.equal(facts.model, "claude-opus-5-5");
  assert.equal(facts.toolCalls, 3);
  assert.equal(facts.inputTokens, 48393);
  assert.equal(facts.outputTokens, 585);
  assert.equal(facts.costUsd, 0.134133);
  assert.equal(facts.outcome, "completed");
  assert.equal(facts.finalText, "Changed `var` to `const` in `add.js` (line 1: `const x = a+b`). Nothing else changed. `node --check add.js` exits 0.");
});

test("parseTirionStream skips bad lines, joins text deltas and keeps verification evidence", () => {
  const stream = ['{"type":"text_delta","data":"SonarQube "}', "not json", "42", '{"type":"text_delta","data":"quality gate passed"}', ""].join("\n");
  const facts = parseTirionStream(stream);
  assert.equal(facts.finalText, "SonarQube quality gate passed");
  assert.deepEqual(facts.evidence, ["SonarQube quality gate passed"]);
});

test("tirionArgs with and without --resume-existing", () => {
  const base = { worktree: "/wt", promptFile: "/w/prompt.md", sessionId: tirionSessionId("sq-a", 2), mode: "build", access: "workspace", permissionMode: "auto-approve-ask" };
  const fresh = ["-C", "/wt", "--prompt", "@/w/prompt.md", "--format", "jsonl", "--mode", "build", "--access", "workspace", "--prompt-permission-mode", "auto-approve-ask", "--session-id", "ns-sq-a-a2"];
  assert.deepEqual(tirionArgs({ ...base, resume: false }), fresh);
  assert.deepEqual(tirionArgs({ ...base, resume: true }), [...fresh, "--resume-existing"]);
});

test("buildFixPrompt names the rule, every issue and the house rules, plus any prior failure", () => {
  const prompt = buildFixPrompt(sampleChore(), INSTALL, TEST, "tests failed: expected 1");
  assert.match(prompt, /Rule: javascript:S3504 \(Variables should be declared with let or const\)/);
  assert.match(prompt, /- lib\/router\/index\.js:12 Unexpected var \(I1\)/);
  assert.match(prompt, /- lib\/router\/index\.js:40 Unexpected var \(I2\)/);
  assert.match(prompt, /Fix only these issues/);
  assert.match(prompt, /Do not add dependencies/);
  assert.match(prompt, /Do not touch tests unless/);
  assert.ok(prompt.includes(`Run the test suite with exactly \`${TEST}\``));
  assert.match(prompt, /checker runs this same command/);
  assert.match(prompt, /tests failed: expected 1/);
  assert.match(prompt, /Dependencies are already installed/);
});

test("the gate chore prompt names the condition, the duplicated files and blocks, the allowed files and the house rules", () => {
  const prompt = buildFixPrompt(sampleGateChore(), INSTALL, TEST);
  assert.match(prompt, /quality gate on main is failing/);
  assert.match(prompt, /Failing condition: new_duplicated_lines_density 4\.2 \(threshold 3\)/);
  assert.match(prompt, /- lib\/router\/index\.js: 24 new duplicated lines/);
  assert.match(prompt, /duplicated block: lib\/router\/index\.js:40-51 = lib\/router\/route\.js:60-71/);
  assert.match(prompt, /You may change only these files: lib\/router\/index\.js, lib\/router\/route\.js/);
  assert.match(prompt, /smallest change that brings the condition back under the threshold/);
  assert.match(prompt, /Do not change any test assertion/);
  assert.match(prompt, /Do not weaken any setting/);
  assert.ok(prompt.includes(`Run the test suite with exactly \`${TEST}\``));
  const issues = buildFixPrompt(sampleGateChore({ condition: { metric: "new_reliability_rating", comparator: "GT", threshold: "1", actual: "3" }, duplications: [], issues: [sampleIssue("B1", 7)], files: ["lib/router/index.js"] }), INSTALL, TEST);
  assert.match(issues, /New issues on main:\n- lib\/router\/index\.js:7 javascript:S3504 Unexpected var/);
});

test("buildFixPrompt for a dependency chore bumps only that package in the file's range style", () => {
  const prompt = buildFixPrompt(sampleDependency({ range: "~2.6.9" }), INSTALL, TEST);
  assert.match(prompt, /Upgrade the npm package debug from 2\.6\.9 to 4\.4\.1 \(major bump\)/);
  assert.match(prompt, /change only the dependencies entry for debug, from "~2\.6\.9" to "~4\.4\.1"/);
  assert.ok(prompt.includes(`Run \`${INSTALL}\` to install it.`));
  assert.match(prompt, /Adapt code or tests only if the new version requires it/);
  assert.match(prompt, /Do not change, add or remove any other dependency/);
  assert.ok(prompt.includes(`Run the test suite with exactly \`${TEST}\``));
  assert.ok(!prompt.includes("Dependencies are already installed"));
});

test("the worker runs Tirion through Omega with an env allowlist and keeps the whole stream", async () => {
  await chmod(fakeTirion, 0o755);
  const dir = await mkdtemp(join(tmpdir(), "ns-tirion-"));
  process.env.SONAR_TOKEN = "sonar-test-token";
  process.env.NS_SHOULD_NOT_LEAK = "leak";
  const worker = createTirionWorker({ command: fakeTirion, mode: "build", access: "workspace", timeoutMinutes: 1, permissionMode: "allow-and-record" });
  const result = await worker.fix({ chore: sampleChore(), attempt: 1, worktree: dir, workDir: join(dir, "work"), installCommand: INSTALL, testCommand: TEST, resume: false });
  assert.equal(result.status, "succeeded");
  assert.equal(result.sessionId, "sess_fd758b6233dd1592");
  assert.equal(result.costUsd, 0.134133);
  const stream = await readFile(result.streamPath, "utf8");
  assert.ok(stream.length > 65_536, `stream has ${stream.length} chars`);
  const info = stream.split("\n").map((l) => (l.startsWith('{"type":"fake_info"') ? JSON.parse(l) : undefined)).find(Boolean);
  assert.ok(info.data.env.includes("SONAR_TOKEN"));
  assert.ok(info.data.env.includes("PATH"));
  assert.ok(!info.data.env.includes("NS_SHOULD_NOT_LEAK"));
  assert.ok(info.data.args.includes("ns-sq-s3504-lib-router-index-a1"));
  assert.equal(info.data.args[info.data.args.indexOf("--prompt-permission-mode") + 1], "allow-and-record");
  assert.match(await readFile(join(dir, "work", "prompt.md"), "utf8"), /Rule: javascript:S3504/);
});

test("the worker starts a fresh session when --resume-existing finds none", async () => {
  await chmod(fakeTirion, 0o755);
  const dir = await mkdtemp(join(tmpdir(), "ns-tirion-"));
  const worker = createTirionWorker({ command: fakeTirion, mode: "build", access: "workspace", timeoutMinutes: 1, permissionMode: "auto-approve-ask" });
  await writeFile(join(dir, ".no-session"), "");
  const result = await worker.fix({ chore: sampleChore(), attempt: 1, worktree: dir, workDir: join(dir, "work"), installCommand: INSTALL, testCommand: TEST, resume: true });
  assert.equal(result.status, "succeeded");
  const runs = (await readFile(join(dir, ".fake-tirion-runs"), "utf8")).trim().split("\n");
  assert.equal(runs.length, 2);
  assert.ok(runs[0]?.endsWith("--resume-existing"));
  assert.ok(!runs[1]?.includes("--resume-existing"));
});

const fallbackConfig: TirionConfig = {
  command: "tirion", mode: "build", access: "workspace", timeoutMinutes: 1, permissionMode: "auto-approve-ask",
  models: [{ providerProfile: "primary", baseModel: "model-one" }, { providerProfile: "backup", baseModel: "model-two" }],
};

async function fallbackRequest(): Promise<FixRequest> {
  const worktree = await mkdtemp(join(tmpdir(), "ns-tirion-fallback-"));
  return { chore: sampleChore(), attempt: 1, worktree, workDir: join(worktree, "work"), installCommand: INSTALL, testCommand: TEST, resume: false };
}

function arg(input: SubagentRunInput, name: string): string | undefined {
  const index = input.profile.args?.indexOf(name) ?? -1;
  return index < 0 ? undefined : input.profile.args?.[index + 1];
}

async function fakeRun(input: SubagentRunInput, status: SubagentRunResult["status"], stderr = "", failure = ""): Promise<SubagentRunResult> {
  const events = [
    { type: "stream_header", data: { session_id: arg(input, "--session-id"), model: arg(input, "--build-base-model") } },
    { type: "session_usage", data: { cost: { input_tokens: 10, output_tokens: 3, estimated_usd_micros: 10_000 } } },
    { type: "completed", data: { text: `SonarQube evidence for ${arg(input, "--build-base-model")}` } },
    ...(failure ? [{ type: "failed", data: { message: failure } }] : []),
  ];
  const stdout = `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
  await input.onStdoutChunk?.(stdout);
  return {
    id: "fake", profileId: input.profile.id, profileName: input.profile.name, runtime: "shell", status,
    command: input.profile.command, args: input.profile.args ?? [], cwd: "", startedAt: "", endedAt: "",
    durationMs: 10, exitCode: status === "succeeded" ? 0 : 1, stdout, stderr, timedOut: false, cancelled: false,
    timeoutMs: 60_000, summary: "", evidence: {
      commandLine: [], sandboxMode: "local", taskPreview: "", stdoutPreview: "", stderrPreview: "", stdoutBytes: 0, stderrBytes: 0,
    },
  };
}

test("the worker falls back on a JSONL rate limit and keeps both streams and usage", async () => {
  const request = await fallbackRequest();
  const calls: SubagentRunInput[] = [];
  const worker = createTirionWorker(fallbackConfig, { async run(input) {
    calls.push(input);
    return calls.length === 1 ? fakeRun(input, "failed", "", "HTTP 429; retry after 2s") : fakeRun(input, "succeeded");
  } });
  const result = await worker.fix(request);
  assert.deepEqual(calls.map((input) => arg(input, "--build-provider-profile")), ["primary", "backup"]);
  assert.deepEqual(calls.map((input) => arg(input, "--build-base-model")), ["model-one", "model-two"]);
  assert.notEqual(arg(calls[0]!, "--session-id"), arg(calls[1]!, "--session-id"));
  assert.equal(result.status, "succeeded");
  assert.equal(result.rateLimitMs, undefined);
  assert.equal(result.model, "model-two");
  assert.equal(result.inputTokens, 20);
  assert.equal(result.outputTokens, 6);
  assert.equal(result.costUsd, 0.02);
  assert.deepEqual(result.evidence, ["SonarQube evidence for model-one", "SonarQube evidence for model-two"]);
  assert.match(await readFile(join(request.workDir, "tirion.jsonl"), "utf8"), /HTTP 429/);
  assert.match(await readFile(result.streamPath, "utf8"), /model-two/);
});

test("the worker returns the longest cooldown and starts a new ladder on retry", async () => {
  const request = await fallbackRequest();
  const calls: SubagentRunInput[] = [];
  const worker = createTirionWorker(fallbackConfig, { async run(input) {
    calls.push(input);
    if (calls.length === 1) return fakeRun(input, "failed", "HTTP 429; retry after 9s");
    if (calls.length === 2) throw new Error("Rate limited; retry after 2s");
    return fakeRun(input, "succeeded");
  } });
  const exhausted = await worker.fix(request);
  assert.equal(exhausted.status, "failed");
  assert.equal(exhausted.rateLimitMs, 9000);
  assert.equal(exhausted.costUsd, 0.01);
  assert.equal(calls.length, 2);
  const retried = await worker.fix({ ...request, resume: true });
  assert.equal(retried.status, "succeeded");
  assert.equal(retried.costUsd, 0.02);
  const retry = calls[2]!;
  assert.equal(arg(retry, "--build-provider-profile"), "primary");
  assert.notEqual(arg(retry, "--session-id"), arg(calls[0]!, "--session-id"));
  assert.ok(!retry.profile.args?.includes("--resume-existing"));
});

test("the worker resumes the active fallback session and retains earlier usage after interruption", async () => {
  const request = await fallbackRequest();
  let sessionId: string | undefined;
  const interrupted = createTirionWorker(fallbackConfig, { async run(input) {
    if (arg(input, "--build-provider-profile") === "primary") return fakeRun(input, "failed", "rate_limit_error");
    sessionId = arg(input, "--session-id");
    await input.onStdoutChunk?.('{"type":"text_delta","data":"interrupted"}\n');
    throw new Error("interrupted");
  } });
  await assert.rejects(interrupted.fix(request), /interrupted/);
  const resumed = createTirionWorker(fallbackConfig, { async run(input) {
    assert.equal(arg(input, "--build-provider-profile"), "backup");
    assert.equal(arg(input, "--session-id"), sessionId);
    assert.ok(input.profile.args?.includes("--resume-existing"));
    return fakeRun(input, "succeeded");
  } });
  const result = await resumed.fix({ ...request, resume: true });
  assert.equal(result.inputTokens, 20);
  assert.equal(result.costUsd, 0.02);
  assert.equal((await readdir(request.workDir)).filter((filename) => filename.endsWith(".jsonl")).length, 3);
});

test("the worker stops on a non-rate-limit failure", async () => {
  const request = await fallbackRequest();
  let calls = 0;
  const worker = createTirionWorker(fallbackConfig, { async run(input) {
    calls += 1;
    return fakeRun(input, "failed", "permission denied");
  } });
  const result = await worker.fix(request);
  assert.equal(calls, 1);
  assert.equal(result.status, "failed");
  assert.equal(result.rateLimitMs, undefined);
});
