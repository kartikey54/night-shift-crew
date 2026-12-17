import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bumpOf, dependencyChoreId, OutdatedError, parseOutdated, scoutDependencies, targetRange } from "../src/deps.ts";
import { fakeProc } from "./helpers/fake-proc.ts";

const PKG = { dependencies: { debug: "^2.6.9", qs: "6.13.0" }, devDependencies: { mocha: "~10.2.0", "@types/node": "^20.1.0" } };

const OUTDATED = {
  qs: { current: "6.13.0", wanted: "6.13.0", latest: "6.14.0", location: "node_modules/qs" },
  debug: { current: "2.6.9", wanted: "2.6.9", latest: "4.4.1" },
  mocha: { wanted: "10.8.2", latest: "10.8.2" },
  "@types/node": [{ current: "20.1.0", wanted: "20.19.0", latest: "24.0.3" }],
  transitive: { current: "1.0.0", wanted: "1.0.0", latest: "2.0.0" },
  broken: "nope",
};

test("bumpOf, targetRange and dependencyChoreId", () => {
  assert.equal(bumpOf("2.6.9", "4.4.1"), "major");
  assert.equal(bumpOf("6.13.0", "6.14.0"), "minor");
  assert.equal(bumpOf("^1.2.3", "1.2.9"), "patch");
  assert.equal(targetRange("^2.6.9", "4.4.1"), "^4.4.1");
  assert.equal(targetRange("~10.2.0", "10.8.2"), "~10.8.2");
  assert.equal(targetRange("6.13.0", "6.14.0"), "6.14.0");
  assert.equal(dependencyChoreId("@types/node", "24.0.3"), "dep-types-node-24.0.3");
  assert.equal(dependencyChoreId("__Lodash.Merge!!", "1.0.0"), "dep-lodash-merge-1.0.0");
});

test("parseOutdated makes one sorted chore per direct dependency with section and range", () => {
  const chores = parseOutdated(OUTDATED, PKG);
  assert.deepEqual(chores.map((c) => [c.id, c.section, c.current, c.latest, c.bump, c.range]), [
    ["dep-types-node-24.0.3", "devDependencies", "20.1.0", "24.0.3", "major", "^20.1.0"],
    ["dep-debug-4.4.1", "dependencies", "2.6.9", "4.4.1", "major", "^2.6.9"],
    ["dep-mocha-10.8.2", "devDependencies", "10.2.0", "10.8.2", "minor", "~10.2.0"],
    ["dep-qs-6.14.0", "dependencies", "6.13.0", "6.14.0", "minor", "6.13.0"],
  ]);
  assert.equal(chores[0]?.kind, "dependency");
  assert.deepEqual(parseOutdated(null, PKG), []);
});

async function checkout(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ns-deps-"));
  await writeFile(join(dir, "package.json"), JSON.stringify(PKG));
  return dir;
}

test("scoutDependencies treats exit code 1 as normal and reads package.json", async () => {
  const dir = await checkout();
  const { run, calls } = fakeProc(() => ({ code: 1, stdout: JSON.stringify({ debug: OUTDATED.debug }) }));
  const chores = await scoutDependencies(dir, run);
  assert.deepEqual(calls.map((c) => [c.cmd, ...c.args, c.cwd]), [["npm", "outdated", "--json", dir]]);
  assert.deepEqual(chores.map((c) => c.id), ["dep-debug-4.4.1"]);
  const empty = fakeProc(() => ({ code: 0, stdout: "" }));
  assert.deepEqual(await scoutDependencies(dir, empty.run), []);
});

test("scoutDependencies fails on other exit codes and on bad JSON", async () => {
  const dir = await checkout();
  await assert.rejects(scoutDependencies(dir, fakeProc(() => ({ code: 254, stderr: "npm ERR! network" })).run), OutdatedError);
  await assert.rejects(scoutDependencies(dir, fakeProc(() => ({ code: 1, stdout: "oops" })).run), /printed no JSON/);
});
