import { test } from "node:test";
import assert from "node:assert/strict";
import {
  choreId,
  createSonarClient,
  groupIntoChores,
  parseGateReport,
  parseGateStatus,
  parseIssuesPage,
  parseRuleName,
  waitForGate,
  type GateStatus,
  type SonarClient,
  type SonarIssue,
} from "../src/sonar.ts";

const cfg = { url: "https://sonar.test", organization: "org", projectKey: "proj" };

function raw(key: string, rule: string, file: string, line: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { key, rule, severity: "MAJOR", type: "CODE_SMELL", message: `m ${key}`, component: `proj:${file}`, line, tags: ["t"], ...extra };
}

function issues(...items: Record<string, unknown>[]): SonarIssue[] {
  return parseIssuesPage({ issues: items }).issues;
}

test("parseIssuesPage reads fields, file paths and paging", () => {
  const page = parseIssuesPage({ paging: { pageIndex: 1, pageSize: 2, total: 3 }, issues: [raw("A", "javascript:S3504", "lib/a.js", 4, { effort: "5min" })] });
  assert.equal(page.total, 3);
  assert.equal(page.pageSize, 2);
  assert.deepEqual(page.issues[0], {
    key: "A",
    rule: "javascript:S3504",
    severity: "MAJOR",
    type: "CODE_SMELL",
    message: "m A",
    component: "proj:lib/a.js",
    file: "lib/a.js",
    line: 4,
    effort: "5min",
    tags: ["t"],
  });
});

test("parseGateStatus and parseRuleName", () => {
  assert.equal(parseGateStatus({ projectStatus: { status: "ERROR" } }), "ERROR");
  assert.equal(parseGateStatus({}), "PENDING");
  assert.equal(parseRuleName({ rule: { key: "js:S1", name: "Use let" } }), "Use let");
});

test("choreId is stable and readable", () => {
  assert.equal(choreId("javascript:S3504", "lib/router/index.js"), "sq-s3504-lib-router-index");
  assert.equal(choreId("ts:S1", "/src/_a__b_.ts"), "sq-s1-src-a-b");
});

test("groupIntoChores keeps test files, skips hotspots and node_modules, and caps issues per chore", () => {
  const list = issues(
    raw("1", "js:S1", "lib/a.js", 30),
    raw("2", "js:S1", "lib/a.js", 10),
    raw("3", "js:S1", "lib/a.js", 20),
    raw("4", "js:S2", "lib/a.js", 1, { severity: "BLOCKER" }),
    raw("5", "js:S1", "test/a.js", 1),
    raw("6", "js:S1", "x/node_modules/y.js", 1),
    raw("7", "js:S1", "lib/b.js", 1, { type: "SECURITY_HOTSPOT" }),
  );
  const chores = groupIntoChores(list, new Map([["js:S1", "Rule one"]]), 2);
  assert.deepEqual(
    chores.map((c) => [c.id, c.issues.map((i) => i.key), c.ruleName, c.severity]),
    [
      ["sq-s1-lib-a", ["2", "3"], "Rule one", "MAJOR"],
      ["sq-s1-lib-a-2", ["1"], "Rule one", "MAJOR"],
      ["sq-s1-test-a", ["5"], "Rule one", "MAJOR"],
      ["sq-s2-lib-a", ["4"], "js:S2", "BLOCKER"],
    ],
  );
});

test("groupIntoChores gives the same ids for re-ordered input", () => {
  const list = issues(raw("1", "js:S1", "lib/a.js", 3), raw("2", "js:S9", "lib/c.js", 1), raw("3", "js:S1", "lib/a.js", 1));
  const ids = (l: SonarIssue[]) => groupIntoChores(l, new Map(), 5).map((c) => `${c.id}:${c.issues.map((i) => i.key)}`);
  assert.deepEqual(ids(list), ids([...list].reverse()));
});

test("the client paginates, sends the token as a header and caches rule names", async () => {
  const urls: string[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    urls.push(url);
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer tok");
    const u = new URL(url);
    if (u.pathname === "/api/rules/show") return Response.json({ rule: { name: "Name" } });
    const p = Number(u.searchParams.get("p"));
    return Response.json({ paging: { pageSize: 1, total: 2 }, issues: [raw(String(p), "js:S1", "lib/a.js", p)] });
  }) as typeof fetch;
  const client = createSonarClient(cfg, "tok", fakeFetch);
  const found = await client.openIssues("main");
  assert.deepEqual(found.map((i) => i.key), ["1", "2"]);
  assert.ok(urls[0]?.includes("branch=main"));
  assert.ok(!urls.some((u) => u.includes("tok")));
  assert.equal(await client.ruleName("js:S1"), "Name");
  assert.equal(await client.ruleName("js:S1"), "Name");
  assert.equal(urls.filter((u) => u.includes("rules/show")).length, 1);
});

test("the client treats a missing gate analysis as pending and fails loudly on errors", async () => {
  const fakeFetch = (async (url: string) => (url.includes("qualitygates") ? new Response("", { status: 404 }) : new Response("", { status: 500 }))) as typeof fetch;
  const client = createSonarClient(cfg, "tok", fakeFetch);
  assert.equal(await client.gate({ pullRequest: 3 }), "PENDING");
  await assert.rejects(client.openIssues("main"), /HTTP 500/);
});

test("parseGateReport keeps only the failing conditions", () => {
  const json = { projectStatus: { status: "ERROR", conditions: [
    { status: "ERROR", metricKey: "new_duplicated_lines_density", comparator: "GT", errorThreshold: "3", actualValue: "4.2" },
    { status: "OK", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "91" },
  ] } };
  assert.deepEqual(parseGateReport(json), { status: "ERROR", failing: [{ metric: "new_duplicated_lines_density", comparator: "GT", threshold: "3", actual: "4.2" }] });
  assert.deepEqual(parseGateReport({}), { status: "PENDING", failing: [] });
});

test("newDuplications lists the files with new duplicated lines and their blocks", async () => {
  const urls: URL[] = [];
  const fakeFetch = (async (url: string) => {
    const u = new URL(url);
    urls.push(u);
    if (u.pathname === "/api/measures/component_tree") {
      return Response.json({ components: [
        { key: "proj:lib/a.js", path: "lib/a.js", measures: [{ metric: "new_duplicated_lines", period: { value: "12" } }] },
        { key: "proj:lib/c.js", path: "lib/c.js", measures: [{ metric: "new_duplicated_lines", periods: [{ index: 1, value: "0" }] }] },
      ] });
    }
    return Response.json({ duplications: [{ blocks: [{ from: 3, size: 12, _ref: "1" }, { from: 40, size: 12, _ref: "2" }] }], files: { "1": { key: "proj:lib/a.js" }, "2": { key: "proj:lib/b.js" } } });
  }) as typeof fetch;
  const found = await createSonarClient(cfg, "tok", fakeFetch).newDuplications("main");
  assert.deepEqual(found, [{ file: "lib/a.js", newLines: 12, duplications: [[{ file: "lib/a.js", from: 3, size: 12 }, { file: "lib/b.js", from: 40, size: 12 }]] }]);
  assert.deepEqual(Object.fromEntries(urls[0]?.searchParams ?? []), { component: "proj", branch: "main", metricKeys: "new_duplicated_lines", qualifiers: "FIL", ps: "500" });
  assert.deepEqual([urls[1]?.pathname, urls[1]?.searchParams.get("key"), urls[1]?.searchParams.get("branch")], ["/api/duplications/show", "proj:lib/a.js", "main"]);
  assert.equal(urls.length, 2);
});

function gateClient(statuses: GateStatus[]): SonarClient {
  let i = 0;
  return {
    openIssues: async () => [],
    prIssues: async () => [],
    ruleName: async (k) => k,
    gate: async () => statuses[Math.min(i++, statuses.length - 1)] as GateStatus,
    gateReport: async () => ({ status: "OK", failing: [] }),
    newDuplications: async () => [],
  };
}

test("waitForGate polls until a final status, with backoff", async () => {
  const waits: number[] = [];
  let clock = 0;
  const sleep = async (ms: number) => {
    waits.push(ms);
    clock += ms;
  };
  const status = await waitForGate(gateClient(["PENDING", "PENDING", "OK"]), 1, { timeoutMs: 600_000, sleep, now: () => clock });
  assert.equal(status, "OK");
  assert.deepEqual(waits, [30_000, 45_000]);
  assert.equal(await waitForGate(gateClient(["ERROR"]), 1, { timeoutMs: 1, sleep, now: () => clock }), "ERROR");
});

test("waitForGate times out", async () => {
  let clock = 0;
  const status = await waitForGate(gateClient(["PENDING"]), 1, { timeoutMs: 100_000, sleep: async (ms) => void (clock += ms), now: () => clock });
  assert.equal(status, "TIMEOUT");
});
