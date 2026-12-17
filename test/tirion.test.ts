import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFixPrompt, createTirionWorker, parseTirionStream, tirionArgs, tirionSessionId } from "../src/tirion.ts";
import { sampleChore, sampleDependency } from "./helpers/fixtures.ts";

const INSTALL = "npm install --no-audit --no-fund --no-package-lock --silent";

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
  const prompt = buildFixPrompt(sampleChore(), INSTALL, "tests failed: expected 1");
  assert.match(prompt, /Rule: javascript:S3504 \(Variables should be declared with let or const\)/);
  assert.match(prompt, /- lib\/router\/index\.js:12 Unexpected var \(I1\)/);
  assert.match(prompt, /- lib\/router\/index\.js:40 Unexpected var \(I2\)/);
  assert.match(prompt, /Fix only these issues/);
  assert.match(prompt, /Do not add dependencies/);
  assert.match(prompt, /Do not touch tests unless/);
  assert.match(prompt, /Run the test suite/);
  assert.match(prompt, /tests failed: expected 1/);
  assert.match(prompt, /Dependencies are already installed/);
});

test("buildFixPrompt for a dependency chore bumps only that package in the file's range style", () => {
  const prompt = buildFixPrompt(sampleDependency({ range: "~2.6.9" }), INSTALL);
  assert.match(prompt, /Upgrade the npm package debug from 2\.6\.9 to 4\.4\.1 \(major bump\)/);
  assert.match(prompt, /change only the dependencies entry for debug, from "~2\.6\.9" to "~4\.4\.1"/);
  assert.ok(prompt.includes(`Run \`${INSTALL}\` to install it.`));
  assert.match(prompt, /Adapt code or tests only if the new version requires it/);
  assert.match(prompt, /Do not change, add or remove any other dependency/);
  assert.match(prompt, /Run the test suite/);
  assert.ok(!prompt.includes("Dependencies are already installed"));
});

test("the worker runs Tirion through Omega with an env allowlist and keeps the whole stream", async () => {
  await chmod(fakeTirion, 0o755);
  const dir = await mkdtemp(join(tmpdir(), "ns-tirion-"));
  process.env.SONAR_TOKEN = "sonar-test-token";
  process.env.NS_SHOULD_NOT_LEAK = "leak";
  const worker = createTirionWorker({ command: fakeTirion, mode: "build", access: "workspace", timeoutMinutes: 1, permissionMode: "allow-and-record" });
  const result = await worker.fix({ chore: sampleChore(), attempt: 1, worktree: dir, workDir: join(dir, "work"), installCommand: INSTALL, resume: false });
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
  const result = await worker.fix({ chore: sampleChore(), attempt: 1, worktree: dir, workDir: join(dir, "work"), installCommand: INSTALL, resume: true });
  assert.equal(result.status, "succeeded");
  const runs = (await readFile(join(dir, ".fake-tirion-runs"), "utf8")).trim().split("\n");
  assert.equal(runs.length, 2);
  assert.ok(runs[0]?.endsWith("--resume-existing"));
  assert.ok(!runs[1]?.includes("--resume-existing"));
});
