import { maskSecrets } from "./log.ts";
import { runProcess, type ProcRunner } from "./proc.ts";

export class RepoLockError extends Error {
  constructor(locked: string, requested: string) {
    super(`refusing to touch ${requested}: this crew is locked to ${locked}`);
    this.name = "RepoLockError";
  }
}

export class GhError extends Error {
  constructor(args: readonly string[], stderr: string) {
    super(maskSecrets(`gh ${args.slice(0, 2).join(" ")} failed: ${stderr.trim()}`));
    this.name = "GhError";
  }
}

export function sameRepo(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function assertRepo(locked: string, requested: string): void {
  if (!sameRepo(locked, requested)) throw new RepoLockError(locked, requested);
}

const REPO_URL = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)/;

/** Throws when any `--repo`/`-R` value or GitHub URL in `args` names a repo other than the locked one. */
export function assertArgsLocked(locked: string, args: readonly string[]): void {
  args.forEach((arg, i) => {
    const previous = args[i - 1];
    if (previous === "--repo" || previous === "-R") assertRepo(locked, arg);
    const url = REPO_URL.exec(arg);
    if (url?.[1] !== undefined) assertRepo(locked, url[1]);
  });
}

export interface PullRequest {
  number: number;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  headRefName: string;
}

export interface NewPullRequest {
  branch: string;
  title: string;
  body: string;
}

export interface GitHub {
  readonly repo: string;
  findPr(branch: string): Promise<PullRequest | undefined>;
  ensurePr(request: NewPullRequest): Promise<PullRequest>;
  label(pr: number, label: string): Promise<void>;
  squashMerge(pr: number): Promise<"merged" | "already_merged">;
  prState(pr: number): Promise<PullRequest>;
}

const PR_FIELDS = "number,url,state,headRefName";

export function createGitHub(lockedRepo: string, baseBranch: string, cwd: string, run: ProcRunner = runProcess): GitHub {
  async function gh(args: string[], input?: string): Promise<string> {
    const full = [...args, "--repo", lockedRepo];
    assertArgsLocked(lockedRepo, full);
    const result = await run("gh", full, input === undefined ? { cwd } : { cwd, input });
    if (result.code !== 0) throw new GhError(full, result.stderr);
    return result.stdout;
  }

  async function view(ref: string): Promise<PullRequest> {
    return JSON.parse(await gh(["pr", "view", ref, "--json", PR_FIELDS])) as PullRequest;
  }

  async function findPr(branch: string): Promise<PullRequest | undefined> {
    const list = JSON.parse(await gh(["pr", "list", "--head", branch, "--state", "all", "--json", PR_FIELDS, "--limit", "5"])) as PullRequest[];
    return list.find((pr) => pr.state !== "CLOSED") ?? list[0];
  }

  return {
    repo: lockedRepo,
    findPr,
    async ensurePr(request) {
      const existing = await findPr(request.branch);
      if (existing !== undefined && existing.state !== "CLOSED") return existing;
      const url = (await gh(["pr", "create", "--head", request.branch, "--base", baseBranch, "--title", request.title, "--body-file", "-"], request.body)).trim();
      return view(url.split("\n").pop() ?? request.branch);
    },
    async label(pr, label) {
      await gh(["label", "create", label, "--force", "--color", "D93F0B", "--description", "Night Shift left this for a human"]);
      await gh(["pr", "edit", String(pr), "--add-label", label]);
    },
    async squashMerge(pr) {
      if ((await view(String(pr))).state === "MERGED") return "already_merged";
      await gh(["pr", "merge", String(pr), "--squash", "--delete-branch"]);
      return "merged";
    },
    prState: (pr) => view(String(pr)),
  };
}
