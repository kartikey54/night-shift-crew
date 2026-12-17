import { maskSecrets } from "./log.ts";
import { runProcess, type ProcRunner } from "./proc.ts";
import { sleepMs } from "./sonar.ts";

const TRANSIENT_MARKERS = [
  "something went wrong while executing your query",
  "was submitted too quickly",
  "timeout",
  "timed out",
  "econnreset",
  "connection reset",
];
const TRANSIENT_PATTERN = /\bHTTP 50[0234]\b|\bEOF\b/;

/** True when gh failed on a GitHub outage or network blip that is worth retrying. */
export function isTransientGhFailure(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return TRANSIENT_MARKERS.some((marker) => lower.includes(marker)) || TRANSIENT_PATTERN.test(stderr);
}

export class RepoLockError extends Error {
  constructor(locked: string, requested: string) {
    super(`refusing to touch ${requested}: this crew is locked to ${locked}`);
    this.name = "RepoLockError";
  }
}

export class GhError extends Error {
  readonly transient: boolean;
  private readonly args: readonly string[];
  private readonly stderr: string;

  constructor(args: readonly string[], stderr: string, retries = 0) {
    const after = retries > 0 ? ` after ${retries} retries` : "";
    super(maskSecrets(`gh ${args.slice(0, 2).join(" ")} failed${after}: ${stderr.trim()}`));
    this.name = "GhError";
    this.transient = isTransientGhFailure(stderr);
    this.args = args;
    this.stderr = stderr;
  }

  afterRetries(retries: number): GhError {
    return new GhError(this.args, this.stderr, retries);
  }
}

export interface GhRetryOptions {
  /** Wait before each retry of a transient failure. Default 15 s, 45 s, 90 s. */
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

const RETRY_DELAYS_MS = [15_000, 45_000, 90_000];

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
  /** Closes the still-open PRs of `branches` with "Superseded by #by". Returns the closed PR numbers. */
  closeSuperseded(branches: readonly string[], by: number): Promise<number[]>;
}

const PR_FIELDS = "number,url,state,headRefName";

function isOpen(pr: PullRequest | undefined): pr is PullRequest {
  return pr !== undefined && pr.state !== "CLOSED";
}

export function createGitHub(
  lockedRepo: string,
  baseBranch: string,
  cwd: string,
  run: ProcRunner = runProcess,
  retry: GhRetryOptions = {},
): GitHub {
  const delays = retry.delaysMs ?? RETRY_DELAYS_MS;
  const sleep = retry.sleep ?? sleepMs;

  /** Runs `op`, retrying transient gh failures; `op` gets the attempt number (0 first). */
  async function retrying<T>(op: (attempt: number) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await op(attempt);
      } catch (error) {
        if (!(error instanceof GhError) || !error.transient) throw error;
        const delay = delays[attempt];
        if (delay === undefined) throw error.afterRetries(attempt);
        await sleep(delay);
      }
    }
  }

  async function ghOnce(args: string[], input?: string): Promise<string> {
    const full = [...args, "--repo", lockedRepo];
    assertArgsLocked(lockedRepo, full);
    const result = await run("gh", full, input === undefined ? { cwd } : { cwd, input });
    if (result.code !== 0) throw new GhError(full, result.stderr);
    return result.stdout;
  }

  function gh(args: string[], input?: string): Promise<string> {
    return retrying(() => ghOnce(args, input));
  }

  async function view(ref: string): Promise<PullRequest> {
    return JSON.parse(await gh(["pr", "view", ref, "--json", PR_FIELDS])) as PullRequest;
  }

  async function findPr(branch: string): Promise<PullRequest | undefined> {
    const list = JSON.parse(await gh(["pr", "list", "--head", branch, "--state", "all", "--json", PR_FIELDS, "--limit", "5"])) as PullRequest[];
    return list.find((pr) => pr.state !== "CLOSED") ?? list[0];
  }

  /** Creates the PR and returns its URL. Before a retry, reuses a PR the failed attempt may have opened. */
  function createPr(request: NewPullRequest): Promise<string> {
    const args = ["pr", "create", "--head", request.branch, "--base", baseBranch, "--title", request.title, "--body-file", "-"];
    return retrying(async (attempt) => {
      const created = attempt > 0 ? await findPr(request.branch) : undefined;
      if (isOpen(created)) return created.url;
      const output = (await ghOnce(args, request.body)).trim();
      return output.split("\n").pop() ?? request.branch;
    });
  }

  return {
    repo: lockedRepo,
    findPr,
    async ensurePr(request) {
      const existing = await findPr(request.branch);
      if (isOpen(existing)) return existing;
      return view(await createPr(request));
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
    async closeSuperseded(branches, by) {
      const closed: number[] = [];
      for (const branch of branches) {
        const pr = await findPr(branch);
        if (pr?.state !== "OPEN" || pr.number === by) continue;
        await gh(["pr", "close", String(pr.number), "--comment", `Superseded by #${by}`]);
        closed.push(pr.number);
      }
      return closed;
    },
  };
}
