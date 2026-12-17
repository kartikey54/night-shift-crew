import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCrew, gatewayProviderFactory, runTriage } from "./agents.ts";
import type { PauseForRateLimit } from "./rate-limit.ts";
import { runBaseline } from "./baseline.ts";
import { runChecks } from "./checks.ts";
import { createChoreMachine, type ChoreDeps } from "./chore-workflow.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { scoutDependencies } from "./deps.ts";
import { createGit } from "./git.ts";
import { createGitHub } from "./github.ts";
import { ensureInstalled } from "./install.ts";
import { createRunLog, envSecrets, formatLine, maskSecrets, type RunLog } from "./log.ts";
import { writeReport } from "./report.ts";
import { abortableSleep, installSignalHandlers, loadShift, resumeShift, runDirOf, runShift, scout, startShift, type ShiftCrew, type ShiftEnv, type ShiftState } from "./shift.ts";
import { createSonarClient } from "./sonar.ts";
import { createTirionWorker } from "./tirion.ts";

export const COMMANDS = ["run", "start", "resume", "status", "report", "scan"] as const;
export type Command = (typeof COMMANDS)[number];

export interface CliArgs {
  command: Command;
  configPath: string;
}

export class UsageError extends Error {}

export const USAGE = "usage: node src/cli.ts <run|start|resume|status|report|scan> [--config nightshift.config.json]";

export function parseArgs(argv: readonly string[]): CliArgs {
  let configPath = "nightshift.config.json";
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--config") {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError("--config needs a path");
      configPath = value;
      i += 1;
    } else {
      rest.push(arg);
    }
  }
  const command = rest[0];
  if (rest.length !== 1 || !(COMMANDS as readonly string[]).includes(command ?? "")) throw new UsageError(`unknown command: ${rest.join(" ") || "(none)"}`);
  return { command: command as Command, configPath };
}

function consoleLog(cfg: Config): RunLog {
  return { line: async (role, message) => void process.stdout.write(`${formatLine(new Date(), role, maskSecrets(message, gatewaySecrets(cfg)))}\n`) };
}

function sonarToken(): string {
  const token = process.env.SONAR_TOKEN;
  if (token === undefined || token === "") throw new UsageError("SONAR_TOKEN is not set");
  return token;
}

function buildDeps(cfg: Config, log: RunLog): ChoreDeps {
  return {
    git: createGit(cfg.target.repoDir, cfg.target.baseBranch, join(cfg.stateDir, "worktrees")),
    github: createGitHub(cfg.target.githubRepo, cfg.target.baseBranch, cfg.target.repoDir),
    sonar: createSonarClient(cfg.sonar, sonarToken()),
    tirion: createTirionWorker(cfg.tirion),
    checks: runChecks,
    install: (worktree, workDir) => ensureInstalled({ worktree, workDir, command: cfg.target.install }),
    cfg,
    log,
    now: () => new Date(),
  };
}

function gatewaySecrets(cfg: Config): string[] {
  return [...envSecrets(), ...Object.values(cfg.gateways ?? {}).map((g) => process.env[g.apiKeyEnv]).filter((key): key is string => !!key)];
}

function makeCrew(cfg: Config, log: RunLog, pause: PauseForRateLimit, signal: AbortSignal): ShiftCrew {
  const deps = { ...buildDeps(cfg, log), pause, signal };
  const crew = createCrew(cfg.models, gatewayProviderFactory(cfg.gateways), { log, pause, signal });
  return {
    baseline: () => runBaseline({ git: deps.git, install: deps.install, cfg, now: deps.now }),
    sonar: deps.sonar,
    fileExists: deps.git.fileExists,
    dependencies: () => scoutDependencies(cfg.target.repoDir),
    triage: crew.call,
    machine: createChoreMachine({ deps, providers: crew.providers, reviewer: crew.reviewer }),
    writeReport: (state, runDir) => writeReport({ runDir, state, log, call: crew.call }),
  };
}

function shiftEnv(cfg: Config): ShiftEnv {
  const controller = new AbortController();
  installSignalHandlers(controller, (text) => process.stdout.write(`${text}\n`));
  return {
    cfg,
    now: () => new Date(),
    sleep: abortableSleep,
    signal: controller.signal,
    makeLog: (runDir) => createRunLog(runDir, { secrets: gatewaySecrets(cfg) }),
    makeCrew: (log, pause) => makeCrew(cfg, log, pause, controller.signal),
  };
}

export function statusText(state: ShiftState | undefined): string {
  if (state === undefined) return "No shift yet.";
  const counts = new Map<string, number>();
  for (const o of state.outcomes) counts.set(o.status, (counts.get(o.status) ?? 0) + 1);
  const outcomes = [...counts.entries()].map(([k, v]) => `${k} ${v}`).join(", ") || "none";
  return [
    `Shift ${state.shiftId}: ${state.finished ? "finished" : "unfinished"}`,
    `Started ${state.startedAt}, ends ${state.endsAt}`,
    `Queue: ${state.queue.length} waiting`,
    `Outcomes: ${outcomes}`,
    `Restarts: ${state.restarts.length}`,
  ].join("\n");
}

async function scanOnly(cfg: Config): Promise<number> {
  const log = consoleLog(cfg);
  const deps = buildDeps(cfg, log);
  const found = await scout(deps.sonar, cfg);
  const upgrades = await scoutDependencies(cfg.target.repoDir);
  const triage = await runTriage(createCrew(cfg.models, gatewayProviderFactory(cfg.gateways), { log }).call, [...found.chores, ...upgrades], deps.git.fileExists, log);
  await log.line("scout", `${found.open} open issues in ${found.chores.length} Sonar chores, ${upgrades.length} outdated packages`);
  for (const d of triage.decisions) await log.line("triage", `${d.id}: ${d.decision} (${d.risk}) ${d.reason}`);
  await log.line("triage", `order: ${triage.order.join(", ") || "(empty)"}`);
  return 0;
}

async function reportOnly(cfg: Config): Promise<number> {
  const state = await loadShift(cfg.stateDir);
  if (state === undefined) throw new UsageError("no shift to report on");
  const runDir = runDirOf(cfg, state.shiftId);
  const log = createRunLog(runDir, { secrets: gatewaySecrets(cfg) });
  await writeReport({ runDir, state, log, call: createCrew(cfg.models, gatewayProviderFactory(cfg.gateways), { log }).call });
  return 0;
}

async function dispatch(args: CliArgs, cfg: Config): Promise<number> {
  switch (args.command) {
    case "run":
      return runShift(shiftEnv(cfg));
    case "start":
      return startShift(shiftEnv(cfg));
    case "resume":
      return resumeShift(shiftEnv(cfg));
    case "status":
      process.stdout.write(`${statusText(await loadShift(cfg.stateDir))}\n`);
      return 0;
    case "report":
      return reportOnly(cfg);
    case "scan":
      return scanOnly(cfg);
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const args = parseArgs(argv);
    return await dispatch(args, await loadConfig(args.configPath));
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n${USAGE}\n`);
      return 2;
    }
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
    process.stderr.write(`${maskSecrets((error as Error).stack ?? String(error))}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
