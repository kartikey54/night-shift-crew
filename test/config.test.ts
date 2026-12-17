import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ConfigError, loadConfig, validateConfig } from "../src/config.ts";

const examplePath = new URL("../nightshift.config.example.json", import.meta.url).pathname;

async function example(): Promise<Record<string, any>> {
  return JSON.parse(await readFile(examplePath, "utf8"));
}

function problemsOf(raw: unknown, dir = "/cfg"): string[] {
  try {
    validateConfig(raw, dir);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  return [];
}

test("the example config loads and paths resolve against the config folder", async () => {
  const config = await loadConfig(examplePath);
  const dir = examplePath.replace(/\/[^/]+$/, "");
  assert.equal(config.target.repoDir, dir.replace(/\/[^/]+$/, "") + "/target");
  assert.equal(config.stateDir, `${dir}/nightshift-state`);
  assert.equal(config.shift.autoMergeRisk, "low");
  assert.deepEqual(config.models.reviewer, ["anthropic:claude-opus-5-5", "proxy:gpt-6.2-sol"]);
  assert.equal(config.gateways?.proxy?.apiKeyEnv, "CLIPROXY_API_KEY");
  assert.equal(config.tirion.models?.[1]?.providerProfile, "openai_compatible");
});

test("trailing slashes are trimmed from the SonarQube URL and gateway base URLs", async () => {
  const raw = await example();
  raw.sonar.url = "https://sonarcloud.io///";
  raw.gateways.proxy.baseUrl = "http://127.0.0.1:8317/v1/";
  const config = validateConfig(raw, "/cfg");
  assert.equal(config.sonar.url, "https://sonarcloud.io");
  assert.equal(config.gateways?.proxy?.baseUrl, "http://127.0.0.1:8317/v1");
});

test("each bad field gets a clear message and all problems are reported at once", async () => {
  const raw = await example();
  raw.target.githubRepo = "not a repo";
  raw.target.lint = "npx eslint";
  raw.models.triage = "claude";
  raw.shift.maxChores = -1;
  raw.shift.autoMergeRisk = "tiny";
  delete raw.sonar.projectKey;
  const problems = problemsOf(raw);
  assert.deepEqual(problems, [
    'target.githubRepo: must look like owner/name (got "not a repo")',
    'target.lint: must contain {files} (got "npx eslint")',
    "sonar.projectKey: must be a non-empty string",
    'models.triage: must be a vendor:model string like anthropic:claude-sonnet-5-5 (got "claude")',
    "shift.maxChores: must be a positive integer",
    "shift.autoMergeRisk: must be one of low, medium, high",
  ]);
});

test("legacy model strings remain valid; malformed lists and gateways are rejected without leaking URLs", async () => {
  const raw = await example();
  raw.models.triage = "anthropic:legacy";
  delete raw.tirion.models;
  assert.equal(validateConfig(raw, "/cfg").models.triage, "anthropic:legacy");
  assert.equal(validateConfig(raw, "/cfg").tirion.models, undefined);
  raw.models.triage = [];
  raw.models.reviewer = ["anthropic:valid", "invalid"];
  raw.gateways.proxy.baseUrl = "https://host/v1?token=private";
  raw.gateways.proxy.apiKeyEnv = "not a name";
  raw.tirion.models = [{ baseModel: "foo" }];
  const errors = problemsOf(raw).join("\n");
  for (const field of ["models.triage", "models.reviewer.1", "gateways.proxy.baseUrl", "gateways.proxy.apiKeyEnv", "tirion.models.0.providerProfile"]) assert.ok(errors.includes(field));
  assert.ok(!errors.includes("private"));
});

test("tirion.permissionMode defaults to auto-approve-ask and is validated", async () => {
  const raw = await example();
  delete raw.tirion.permissionMode;
  assert.equal(validateConfig(raw, "/cfg").tirion.permissionMode, "auto-approve-ask");
  raw.tirion.permissionMode = "fail-on-ask";
  assert.equal(validateConfig(raw, "/cfg").tirion.permissionMode, "fail-on-ask");
  raw.tirion.permissionMode = "yolo";
  assert.deepEqual(problemsOf(raw), ["tirion.permissionMode: must be one of fail-on-ask, allow-and-record, auto-approve-ask"]);
});

test("shift.maxDependencyChores defaults to 12 and must be a positive integer", async () => {
  const raw = await example();
  assert.equal(validateConfig(raw, "/cfg").shift.maxDependencyChores, 12);
  delete raw.shift.maxDependencyChores;
  assert.equal(validateConfig(raw, "/cfg").shift.maxDependencyChores, 12);
  raw.shift.maxDependencyChores = 0;
  assert.deepEqual(problemsOf(raw), ["shift.maxDependencyChores: must be a positive integer"]);
});

test("shift.testReruns defaults to 1 and must be an integer of 0 or more", async () => {
  const raw = await example();
  delete raw.shift.testReruns;
  assert.equal(validateConfig(raw, "/cfg").shift.testReruns, 1);
  raw.shift.testReruns = 0;
  assert.equal(validateConfig(raw, "/cfg").shift.testReruns, 0);
  raw.shift.testReruns = 1.5;
  assert.deepEqual(problemsOf(raw), ["shift.testReruns: must be an integer of 0 or more"]);
  raw.shift.testReruns = -1;
  assert.deepEqual(problemsOf(raw), ["shift.testReruns: must be an integer of 0 or more"]);
});

test("shift.chaosKillAfterMinutes defaults to null and must be positive when set", async () => {
  const raw = await example();
  assert.equal(validateConfig(raw, "/cfg").shift.chaosKillAfterMinutes, null);
  delete raw.shift.chaosKillAfterMinutes;
  assert.equal(validateConfig(raw, "/cfg").shift.chaosKillAfterMinutes, null);
  raw.shift.chaosKillAfterMinutes = 45;
  assert.equal(validateConfig(raw, "/cfg").shift.chaosKillAfterMinutes, 45);
  raw.shift.chaosKillAfterMinutes = -1;
  assert.deepEqual(problemsOf(raw), ["shift.chaosKillAfterMinutes: must be a positive number"]);
});

test("stateDir is rejected when any folder in its absolute path starts with a dot", async () => {
  const raw = await example();
  for (const [stateDir, dir] of [[".nightshift", "/cfg"], ["state", "/home/me/.cache/crew"], ["../.hidden/state", "/cfg"]] as const) {
    raw.stateDir = stateDir;
    const problems = problemsOf(raw, dir);
    assert.equal(problems.length, 1, stateDir);
    assert.match(problems[0] ?? "", /^config\.stateDir: must not be inside a folder whose name starts with a dot .*static file servers refuse dot-folders$/);
  }
  raw.stateDir = "./state/../nightshift-state";
  assert.equal(validateConfig(raw, "/cfg").stateDir, "/cfg/nightshift-state");
});

test("a missing section and a non-object config are reported", () => {
  assert.ok(problemsOf(null).includes("config: must be a JSON object"));
  assert.ok(problemsOf({}).includes("tirion: must be an object"));
});

test("loadConfig reports unreadable JSON", async () => {
  await assert.rejects(loadConfig("/nonexistent/nightshift.json"), ConfigError);
});
