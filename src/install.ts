import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runProcess, runShell, tail, type ProcRunner } from "./proc.ts";
import { readJson, writeJsonAtomic } from "./store.ts";

export interface InstallResult {
  ran: boolean;
  ok: boolean;
  summary: string;
  tail: string;
}

export interface InstallStamp {
  packageJsonSha256: string;
  command: string;
  at: string;
}

export interface InstallInput {
  worktree: string;
  workDir: string;
  command: string;
  run?: ProcRunner;
  now?: () => Date;
}

export const INSTALL_STAMP = "install-stamp.json";
const INSTALL_TIMEOUT_MS = 20 * 60_000;

export async function packageJsonHash(dir: string): Promise<string> {
  try {
    return createHash("sha256").update(await readFile(join(dir, "package.json"))).digest("hex");
  } catch {
    return "no-package-json";
  }
}

/** Installs dependencies in a worktree unless node_modules exists and package.json is unchanged since the last install. */
export async function ensureInstalled(input: InstallInput): Promise<InstallResult> {
  const hash = await packageJsonHash(input.worktree);
  const stampPath = join(input.workDir, INSTALL_STAMP);
  const stamp = await readJson<InstallStamp>(stampPath);
  const current = stamp?.packageJsonSha256 === hash && stamp.command === input.command;
  if (current && existsSync(join(input.worktree, "node_modules"))) {
    return { ran: false, ok: true, summary: "install skipped: node_modules is current", tail: "" };
  }
  const result = await runShell(input.run ?? runProcess, input.command, { cwd: input.worktree, timeoutMs: INSTALL_TIMEOUT_MS });
  const output = tail(`${result.stdout}\n${result.stderr}`);
  if (result.code !== 0 || result.timedOut) {
    return { ran: true, ok: false, summary: result.timedOut ? "install timed out" : `install failed (exit ${result.code})`, tail: output };
  }
  const now = input.now ?? (() => new Date());
  await writeJsonAtomic(stampPath, { packageJsonSha256: hash, command: input.command, at: now().toISOString() } satisfies InstallStamp);
  return { ran: true, ok: true, summary: "install finished", tail: output };
}
