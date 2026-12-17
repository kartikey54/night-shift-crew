import { test } from "node:test";
import assert from "node:assert/strict";
import { assertArgsLocked, assertRepo, createGitHub, GhError, isTransientGhFailure, RepoLockError } from "../src/github.ts";
import { fakeProc } from "./helpers/fake-proc.ts";

const REPO = "kartikey54/nightshift-express";

test("assertRepo refuses another repo", () => {
  assert.doesNotThrow(() => assertRepo(REPO, "Kartikey54/NightShift-Express"));
  assert.throws(() => assertRepo(REPO, "expressjs/express"), RepoLockError);
  assert.throws(() => assertArgsLocked(REPO, ["pr", "view", "https://github.com/expressjs/express/pull/1"]), RepoLockError);
  assert.throws(() => assertArgsLocked(REPO, ["pr", "list", "-R", "other/repo"]), RepoLockError);
});

test("every gh call is pinned with --repo to the locked repo", async () => {
  const { run, calls } = fakeProc((c) => (c.args[1] === "view" ? { stdout: JSON.stringify({ number: 4, state: "OPEN" }) } : undefined));
  const gh = createGitHub(REPO, "main", "/repo", run);
  await gh.label(4, "needs-human");
  await gh.squashMerge(4);
  assert.ok(calls.length >= 3);
  for (const call of calls) assert.deepEqual(call.args.slice(-2), ["--repo", REPO]);
  assert.ok(calls.some((c) => c.args.join(" ").startsWith("pr merge 4 --squash --delete-branch")));
});

test("ensurePr reuses an open PR for the branch", async () => {
  const existing = { number: 7, url: `https://github.com/${REPO}/pull/7`, state: "OPEN", headRefName: "b" };
  const { run, calls } = fakeProc(() => ({ stdout: JSON.stringify([existing]) }));
  const pr = await createGitHub(REPO, "main", "/repo", run).ensurePr({ branch: "b", title: "t", body: "x" });
  assert.equal(pr.number, 7);
  assert.ok(!calls.some((c) => c.args[1] === "create"));
});

test("ensurePr creates a PR with the body on stdin when none exists", async () => {
  const url = `https://github.com/${REPO}/pull/9`;
  const { run, calls } = fakeProc((c) => {
    if (c.args[1] === "list") return { stdout: "[]" };
    if (c.args[1] === "create") return { stdout: `${url}\n` };
    return { stdout: JSON.stringify({ number: 9, url, state: "OPEN", headRefName: "b" }) };
  });
  const pr = await createGitHub(REPO, "main", "/repo", run).ensurePr({ branch: "b", title: "t", body: "the body" });
  assert.equal(pr.number, 9);
  assert.equal(calls.find((c) => c.args[1] === "create")?.input, "the body");
});

function recordSleeps(): { sleeps: number[]; sleep: (ms: number) => Promise<void> } {
  const sleeps: number[] = [];
  return { sleeps, sleep: async (ms) => void sleeps.push(ms) };
}

const OPEN_PR = { number: 9, url: `https://github.com/${REPO}/pull/9`, state: "OPEN", headRefName: "b" };
const OUTAGE = { code: 1, stderr: "HTTP 500: GraphQL: Something went wrong while executing your query (https://api.github.com/graphql)" };

test("isTransientGhFailure spots outages and network blips only", () => {
  for (const text of ["HTTP 502: Bad Gateway", "HTTP 504", "was submitted too quickly", "read: connection reset by peer", "ECONNRESET", "Post: EOF", "i/o timeout", "request timed out"]) {
    assert.ok(isTransientGhFailure(text), text);
  }
  for (const text of ["HTTP 401: Bad credentials", "HTTP 404: Not Found", "a pull request for branch b already exists", "Validation Failed"]) {
    assert.ok(!isTransientGhFailure(text), text);
  }
});

test("a transient gh failure is retried after a backoff and then succeeds", async () => {
  const { sleeps, sleep } = recordSleeps();
  let views = 0;
  const { run } = fakeProc(() => (++views === 1 ? { code: 1, stderr: "HTTP 502: Bad Gateway" } : { stdout: JSON.stringify(OPEN_PR) }));
  const pr = await createGitHub(REPO, "main", "/repo", run, { sleep }).prState(9);
  assert.equal(pr.number, 9);
  assert.deepEqual(sleeps, [15_000]);
});

test("a gh call gives up after 3 retries and says so", async () => {
  const { sleeps, sleep } = recordSleeps();
  const { run, calls } = fakeProc(() => OUTAGE);
  await assert.rejects(createGitHub(REPO, "main", "/repo", run, { sleep }).squashMerge(4), (error: unknown) => {
    assert.ok(error instanceof GhError);
    assert.match(error.message, /^gh pr view failed after 3 retries: HTTP 500/);
    return true;
  });
  assert.equal(calls.length, 4);
  assert.deepEqual(sleeps, [15_000, 45_000, 90_000]);
});

test("a non-transient gh failure fails at once", async () => {
  const { sleeps, sleep } = recordSleeps();
  const { run, calls } = fakeProc(() => ({ code: 1, stderr: "HTTP 401: Bad credentials" }));
  await assert.rejects(createGitHub(REPO, "main", "/repo", run, { sleep }).label(4, "needs-human"), /^GhError: gh label create failed: HTTP 401/);
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test("ensurePr reuses the PR that a failed pr create opened anyway", async () => {
  const { sleeps, sleep } = recordSleeps();
  let created = false;
  const { run, calls } = fakeProc((c) => {
    if (c.args[1] === "list") return { stdout: JSON.stringify(created ? [OPEN_PR] : []) };
    if (c.args[1] === "create") {
      created = true;
      return OUTAGE;
    }
    return { stdout: JSON.stringify(OPEN_PR) };
  });
  const pr = await createGitHub(REPO, "main", "/repo", run, { sleep }).ensurePr({ branch: "b", title: "t", body: "x" });
  assert.equal(pr.number, 9);
  assert.equal(calls.filter((c) => c.args[1] === "create").length, 1);
  assert.deepEqual(sleeps, [15_000]);
});

test("closeSuperseded closes an earlier attempt's open PR once, with a comment", async () => {
  const open = { number: 5, url: `https://github.com/${REPO}/pull/5`, state: "OPEN", headRefName: "nightshift/x-a1" };
  const merged = { number: 6, url: `https://github.com/${REPO}/pull/6`, state: "MERGED", headRefName: "nightshift/x-a2" };
  const { run, calls } = fakeProc((c) => {
    if (c.args[1] === "list") return { stdout: JSON.stringify([open, merged].filter((pr) => pr.headRefName === c.args[3])) };
    if (c.args[1] === "close") open.state = "CLOSED";
    return undefined;
  });
  const gh = createGitHub(REPO, "main", "/repo", run);
  assert.deepEqual(await gh.closeSuperseded(["nightshift/x-a1", "nightshift/x-a2", "nightshift/x-a3"], 7), [5]);
  assert.deepEqual(await gh.closeSuperseded(["nightshift/x-a1", "nightshift/x-a2"], 7), []);
  const closes = calls.filter((c) => c.args[1] === "close").map((c) => c.args);
  assert.deepEqual(closes, [["pr", "close", "5", "--comment", "Superseded by #7", "--repo", REPO]]);
});

test("squashMerge treats an already merged PR as success", async () => {
  const { run, calls } = fakeProc(() => ({ stdout: JSON.stringify({ number: 4, state: "MERGED" }) }));
  assert.equal(await createGitHub(REPO, "main", "/repo", run).squashMerge(4), "already_merged");
  assert.ok(!calls.some((c) => c.args[1] === "merge"));
});
