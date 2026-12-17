import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { maskSecrets } from "./log.ts";
import { runProcess, type ProcRunner } from "./proc.ts";

export interface NumstatRow {
  file: string;
  added: number;
  removed: number;
  status: "A" | "M" | "D";
}

export interface Worktree {
  path: string;
  branch: string;
}

export interface Git {
  ensureWorktree(choreId: string, attempt: number): Promise<Worktree>;
  /** A fresh detached worktree of the base branch under the worktree root. Returns its path. */
  addBaseWorktree(name: string): Promise<string>;
  removeWorktree(path: string): Promise<void>;
  diffNumstat(path: string): Promise<NumstatRow[]>;
  diffText(path: string, maxLines: number): Promise<string>;
  commitAll(path: string, message: string): Promise<string>;
  headSha(path: string): Promise<string>;
  remoteSha(branch: string): Promise<string | undefined>;
  push(path: string, branch: string): Promise<void>;
  pullBase(): Promise<void>;
  fileExists(file: string): boolean;
}

export class GitError extends Error {
  constructor(args: readonly string[], stderr: string) {
    super(maskSecrets(`git ${args.join(" ")} failed: ${stderr.trim()}`));
    this.name = "GitError";
  }
}

export function branchName(choreId: string, attempt: number): string {
  return `nightshift/${choreId}-a${attempt}`;
}

function toStatus(letter: string): NumstatRow["status"] {
  if (letter.startsWith("A")) return "A";
  if (letter.startsWith("D")) return "D";
  return "M";
}

function count(value: string | undefined): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Parses `git diff --numstat --no-renames` and `git diff --name-status --no-renames` output. Binary files count 0 lines. */
export function parseNumstat(numstat: string, nameStatus: string): NumstatRow[] {
  const statuses = new Map<string, string>();
  for (const line of nameStatus.split("\n").filter(Boolean)) {
    const [letter = "M", file = ""] = line.split("\t");
    statuses.set(file, letter);
  }
  return numstat
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [added, removed, file = ""] = line.split("\t");
      return { file, added: count(added), removed: count(removed), status: toStatus(statuses.get(file) ?? "M") };
    });
}

export function createGit(repoDir: string, baseBranch: string, worktreeRoot: string, run: ProcRunner = runProcess): Git {
  const baseRef = `origin/${baseBranch}`;

  async function git(cwd: string, args: string[], okCodes: readonly number[] = [0]): Promise<string> {
    const result = await run("git", args, { cwd });
    if (!okCodes.includes(result.code)) throw new GitError(args, result.stderr);
    return result.stdout;
  }

  async function branchExists(branch: string): Promise<boolean> {
    const result = await run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repoDir });
    return result.code === 0;
  }

  async function stageAll(path: string): Promise<void> {
    await git(path, ["add", "-A"]);
  }

  async function removeWorktree(path: string): Promise<void> {
    // Fails harmlessly when the path is not a worktree; the folder is removed either way.
    await run("git", ["worktree", "remove", "--force", path], { cwd: repoDir });
    await rm(path, { recursive: true, force: true });
    await git(repoDir, ["worktree", "prune"]);
  }

  return {
    async addBaseWorktree(name) {
      const path = join(worktreeRoot, name);
      await git(repoDir, ["fetch", "origin", baseBranch]);
      await removeWorktree(path);
      await git(repoDir, ["worktree", "add", "--detach", path, baseRef]);
      return path;
    },
    removeWorktree,
    async ensureWorktree(choreId, attempt) {
      const branch = branchName(choreId, attempt);
      const path = join(worktreeRoot, `${choreId}-a${attempt}`);
      if (existsSync(join(path, ".git"))) return { path, branch };
      await git(repoDir, ["fetch", "origin", baseBranch]);
      await git(repoDir, ["worktree", "prune"]);
      const args = (await branchExists(branch)) ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, baseRef];
      await git(repoDir, args);
      return { path, branch };
    },
    async diffNumstat(path) {
      await stageAll(path);
      const numstat = await git(path, ["diff", "--cached", "--numstat", "--no-renames", baseRef]);
      const nameStatus = await git(path, ["diff", "--cached", "--name-status", "--no-renames", baseRef]);
      return parseNumstat(numstat, nameStatus);
    },
    async diffText(path, maxLines) {
      await stageAll(path);
      const text = await git(path, ["diff", "--cached", "--no-renames", baseRef]);
      const lines = text.split("\n");
      if (lines.length <= maxLines) return text;
      return `${lines.slice(0, maxLines).join("\n")}\n... diff trimmed, ${lines.length - maxLines} more lines`;
    },
    async commitAll(path, message) {
      await stageAll(path);
      const staged = await run("git", ["diff", "--cached", "--quiet"], { cwd: path });
      if (staged.code !== 0) await git(path, ["commit", "-q", "-m", message]);
      return (await git(path, ["rev-parse", "HEAD"])).trim();
    },
    async headSha(path) {
      return (await git(path, ["rev-parse", "HEAD"])).trim();
    },
    async remoteSha(branch) {
      const out = await git(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]);
      const sha = out.split(/\s+/)[0] ?? "";
      return sha === "" ? undefined : sha;
    },
    async push(path, branch) {
      await git(path, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
    },
    async pullBase() {
      await git(repoDir, ["pull", "-q", "--ff-only", "origin", baseBranch]);
    },
    fileExists(file) {
      return existsSync(join(repoDir, file));
    },
  };
}
