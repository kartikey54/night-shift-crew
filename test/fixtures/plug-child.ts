// Child process for the pull-the-plug test: runs one chore with fake tools where `fix` never returns.
// The parent kills it with SIGKILL once the checkpoint after `prepare` is on disk.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { choreWorkDir, createCheckpointSaver, createChoreMachine } from "../../src/chore-workflow.ts";
import { fakeWorld, reviewerModel, reviewerSetup } from "../helpers/fake-deps.ts";
import { plugInput, countPrepare } from "../helpers/plug.ts";

const stateDir = process.argv[2] ?? "";
const world = fakeWorld({ stateDir, fix: () => new Promise(() => setInterval(() => undefined, 1000)) });
countPrepare(world, join(stateDir, "prepare-runs"), appendFileSync);
const machine = createChoreMachine({ deps: world.deps, ...reviewerSetup(reviewerModel("{}")) });
const input = plugInput();
await machine.run(input, { onEvent: createCheckpointSaver(choreWorkDir(stateDir, input.choreId, input.attempt)) });
