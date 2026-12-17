import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Heartbeat, heartbeatPath, readLastHeartbeat } from "../src/heartbeat.ts";
import { memoryLog } from "./helpers/fake-deps.ts";

const T0 = new Date("2026-12-17T02:00:00.000Z").getTime();

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "ns-heartbeat-"));
  const clock = { t: T0 };
  const lines: string[] = [];
  const runDir = join(dir, "run");
  const stateDir = join(dir, "state");
  const heartbeat = new Heartbeat({ runDir, stateDir, log: memoryLog(lines), now: () => new Date(clock.t) });
  const events = async () => (await readFile(join(runDir, "events.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  return { heartbeat, clock, lines, stateDir, events };
}

test("every beat touches the heartbeat file and writes an event; idle beats name no chore", async () => {
  const { heartbeat, clock, lines, stateDir, events } = await setup();
  await heartbeat.beat();
  clock.t += 60_000;
  await heartbeat.beat();
  assert.equal((await readFile(heartbeatPath(stateDir), "utf8")).trim(), new Date(T0 + 60_000).toISOString());
  const all = await events();
  assert.equal(all.length, 2);
  assert.deepEqual([all[0].event, all[0].role, all[0].chore, all[0].data], ["heartbeat", "system", undefined, { step: "idle" }]);
  assert.deepEqual(lines, []);
});

test("the human log gets one line per ten minutes on the same chore, with the step and its elapsed time", async () => {
  const { heartbeat, clock, lines, events } = await setup();
  heartbeat.setActivity("sq-a", "fix");
  for (let minute = 1; minute <= 21; minute += 1) {
    clock.t += 60_000;
    await heartbeat.beat();
  }
  assert.deepEqual(lines, ["system: still working on sq-a, step fix, 10m00s", "system: still working on sq-a, step fix, 20m00s"]);
  const last = (await events()).at(-1);
  assert.deepEqual([last.chore, last.data], ["sq-a", { step: "fix", elapsedMs: 21 * 60_000 }]);
  heartbeat.setActivity("sq-a", "check");
  clock.t += 60_000;
  await heartbeat.beat();
  assert.equal(lines.length, 2, "a new step on the same chore keeps the ten-minute rhythm");
  heartbeat.setActivity("sq-b", "fix");
  clock.t += 9 * 60_000;
  await heartbeat.beat();
  assert.equal(lines.length, 2, "a new chore starts its own ten minutes");
  assert.deepEqual(heartbeat.current(), { choreId: "sq-b", step: "fix", stepStartedAt: T0 + 22 * 60_000 });
  heartbeat.clearActivity();
  assert.equal(heartbeat.current(), undefined);
});

test("start beats at once and stop clears the timer", async () => {
  const { heartbeat, stateDir } = await setup();
  await heartbeat.start();
  heartbeat.stop();
  assert.equal((await readLastHeartbeat(stateDir))?.getTime(), T0);
});

test("readLastHeartbeat reads the timestamp, falls back to the file time, and is undefined without a file", async () => {
  const { stateDir, heartbeat } = await setup();
  assert.equal(await readLastHeartbeat(stateDir), undefined);
  await heartbeat.beat();
  await writeFile(heartbeatPath(stateDir), "garbage");
  const mtime = new Date("2026-12-17T01:00:00.000Z");
  await utimes(heartbeatPath(stateDir), mtime, mtime);
  assert.equal((await readLastHeartbeat(stateDir))?.getTime(), mtime.getTime());
});
