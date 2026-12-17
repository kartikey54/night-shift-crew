import type { SonarConfig } from "./config.ts";

export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  type: string;
  message: string;
  component: string;
  file: string;
  line?: number;
  effort?: string;
  tags: string[];
  creationDate?: string;
}

export interface Chore {
  id: string;
  rule: string;
  ruleName: string;
  file: string;
  issues: SonarIssue[];
  severity: string;
  types: string[];
  oldest: string;
}

export type GateStatus = "OK" | "ERROR" | "WARN" | "NONE" | "PENDING";

export interface IssuesPage {
  issues: SonarIssue[];
  total: number;
  pageSize: number;
}

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj {
  return typeof value === "object" && value !== null ? (value as Obj) : {};
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function fileOfComponent(component: string): string {
  const at = component.indexOf(":");
  return at === -1 ? component : component.slice(at + 1);
}

function parseIssue(raw: unknown): SonarIssue {
  const o = obj(raw);
  const component = str(o.component);
  const issue: SonarIssue = {
    key: str(o.key),
    rule: str(o.rule),
    severity: str(o.severity, "INFO"),
    type: str(o.type, "CODE_SMELL"),
    message: str(o.message),
    component,
    file: fileOfComponent(component),
    tags: Array.isArray(o.tags) ? o.tags.filter((t): t is string => typeof t === "string") : [],
  };
  const line = num(o.line);
  if (line !== undefined) issue.line = line;
  if (typeof o.effort === "string") issue.effort = o.effort;
  if (typeof o.creationDate === "string") issue.creationDate = o.creationDate;
  return issue;
}

export function parseIssuesPage(json: unknown): IssuesPage {
  const o = obj(json);
  const paging = obj(o.paging);
  const issues = Array.isArray(o.issues) ? o.issues.map(parseIssue) : [];
  return {
    issues,
    total: num(paging.total) ?? num(o.total) ?? issues.length,
    pageSize: num(paging.pageSize) ?? num(o.ps) ?? 500,
  };
}

const GATE_STATUSES: readonly GateStatus[] = ["OK", "ERROR", "WARN", "NONE"];

export function parseGateStatus(json: unknown): GateStatus {
  const status = str(obj(obj(json).projectStatus).status);
  return (GATE_STATUSES as readonly string[]).includes(status) ? (status as GateStatus) : "PENDING";
}

export function parseRuleName(json: unknown): string {
  const rule = obj(obj(json).rule);
  return str(rule.name, str(rule.key));
}

export function isScoutable(issue: SonarIssue): boolean {
  if (issue.type === "SECURITY_HOTSPOT") return false;
  const parts = issue.file.split("/");
  return parts[0] !== "test" && !parts.includes("node_modules");
}

export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function choreId(rule: string, file: string): string {
  const ruleKey = rule.includes(":") ? rule.slice(rule.indexOf(":") + 1) : rule;
  const withoutExt = file.replace(/\.[a-z0-9]+$/i, "");
  return `sq-${slug(ruleKey)}-${slug(withoutExt)}`;
}

const SEVERITY_ORDER = ["INFO", "MINOR", "MAJOR", "CRITICAL", "BLOCKER"];

function worstSeverity(issues: SonarIssue[]): string {
  return issues.reduce((worst, i) => (SEVERITY_ORDER.indexOf(i.severity) > SEVERITY_ORDER.indexOf(worst) ? i.severity : worst), "INFO");
}

function byPosition(a: SonarIssue, b: SonarIssue): number {
  return (a.line ?? 0) - (b.line ?? 0) || a.key.localeCompare(b.key);
}

function makeChore(id: string, issues: SonarIssue[], ruleNames: ReadonlyMap<string, string>): Chore {
  const first = issues[0] as SonarIssue;
  const dates = issues.map((i) => i.creationDate ?? "").filter((d) => d !== "").sort();
  return {
    id,
    rule: first.rule,
    ruleName: ruleNames.get(first.rule) ?? first.rule,
    file: first.file,
    issues,
    severity: worstSeverity(issues),
    types: [...new Set(issues.map((i) => i.type))].sort(),
    oldest: dates[0] ?? "",
  };
}

export function groupIntoChores(issues: SonarIssue[], ruleNames: ReadonlyMap<string, string>, perChore: number): Chore[] {
  const groups = new Map<string, SonarIssue[]>();
  for (const issue of issues.filter(isScoutable)) {
    const key = choreId(issue.rule, issue.file);
    groups.set(key, [...(groups.get(key) ?? []), issue]);
  }
  const chores: Chore[] = [];
  for (const key of [...groups.keys()].sort()) {
    const sorted = (groups.get(key) ?? []).sort(byPosition);
    for (let start = 0; start < sorted.length; start += perChore) {
      const index = start / perChore;
      chores.push(makeChore(index === 0 ? key : `${key}-${index + 1}`, sorted.slice(start, start + perChore), ruleNames));
    }
  }
  return chores;
}

export class SonarError extends Error {
  readonly status: number;

  constructor(status: number, path: string) {
    super(`SonarQube request failed with HTTP ${status}: ${path}`);
    this.name = "SonarError";
    this.status = status;
  }
}

export interface GateQuery {
  pullRequest?: number;
  branch?: string;
}

export interface SonarClient {
  openIssues(branch: string): Promise<SonarIssue[]>;
  prIssues(pullRequest: number): Promise<SonarIssue[]>;
  ruleName(key: string): Promise<string>;
  gate(query: GateQuery): Promise<GateStatus>;
}

const ISSUE_FIELDS = "key,rule,severity,type,message,component,line,effort,tags,creationDate";

export function createSonarClient(cfg: SonarConfig, token: string, fetchFn: typeof fetch = fetch): SonarClient {
  const ruleCache = new Map<string, string>();

  async function get(path: string, params: Record<string, string>, allow404 = false): Promise<unknown> {
    const query = new URLSearchParams(params).toString();
    const response = await fetchFn(`${cfg.url}${path}?${query}`, { headers: { Authorization: `Bearer ${token}` } });
    if (allow404 && response.status === 404) return {};
    if (!response.ok) throw new SonarError(response.status, path);
    return response.json();
  }

  async function allIssues(scope: Record<string, string>): Promise<SonarIssue[]> {
    const issues: SonarIssue[] = [];
    for (let page = 1; ; page += 1) {
      const params = { componentKeys: cfg.projectKey, organization: cfg.organization, resolved: "false", ps: "500", p: String(page), additionalFields: "_all", f: ISSUE_FIELDS, ...scope };
      const parsed = parseIssuesPage(await get("/api/issues/search", params));
      issues.push(...parsed.issues);
      if (parsed.issues.length === 0 || page * parsed.pageSize >= parsed.total || page >= 20) return issues;
    }
  }

  return {
    openIssues: (branch) => allIssues({ branch }),
    prIssues: (pullRequest) => allIssues({ pullRequest: String(pullRequest) }),
    async ruleName(key) {
      const cached = ruleCache.get(key);
      if (cached !== undefined) return cached;
      const name = parseRuleName(await get("/api/rules/show", { key, organization: cfg.organization }, true)) || key;
      ruleCache.set(key, name);
      return name;
    },
    async gate(query) {
      const params: Record<string, string> = { projectKey: cfg.projectKey };
      if (query.pullRequest !== undefined) params.pullRequest = String(query.pullRequest);
      if (query.branch !== undefined) params.branch = query.branch;
      return parseGateStatus(await get("/api/qualitygates/project_status", params, true));
    },
  };
}

export interface WaitOptions {
  timeoutMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  firstDelayMs?: number;
  maxDelayMs?: number;
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isFinal(status: GateStatus): boolean {
  return status === "OK" || status === "ERROR" || status === "WARN";
}

export async function waitForGate(client: SonarClient, pullRequest: number, options: WaitOptions): Promise<GateStatus | "TIMEOUT"> {
  const sleep = options.sleep ?? sleepMs;
  const now = options.now ?? Date.now;
  const deadline = now() + options.timeoutMs;
  let delay = options.firstDelayMs ?? 30_000;
  for (;;) {
    const status = await client.gate({ pullRequest });
    if (isFinal(status)) return status;
    if (now() + delay > deadline) return "TIMEOUT";
    await sleep(delay);
    delay = Math.min(Math.round(delay * 1.5), options.maxDelayMs ?? 120_000);
  }
}
