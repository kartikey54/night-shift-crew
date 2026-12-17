import type { DuplicatedBlock, DuplicatedFile, GateCondition, SonarIssue } from "./sonar.ts";

export type ChoreKind = "sonar" | "dependency" | "gate";
export type Bump = "major" | "minor" | "patch";
export type DependencySection = "dependencies" | "devDependencies";

export interface SonarChore {
  kind: "sonar";
  id: string;
  rule: string;
  ruleName: string;
  file: string;
  issues: SonarIssue[];
  severity: string;
  types: string[];
  oldest: string;
}

export interface DependencyChore {
  kind: "dependency";
  id: string;
  name: string;
  current: string;
  wanted: string;
  latest: string;
  bump: Bump;
  section: DependencySection;
  /** The range package.json has now, for example `^4.17.1`. */
  range: string;
}

/** Brings one failing quality gate condition on the base branch back under its threshold. */
export interface GateChore {
  kind: "gate";
  id: string;
  branch: string;
  condition: GateCondition;
  /** Set for a duplication condition. */
  duplications: DuplicatedFile[];
  /** New issues on the branch, set for other conditions. */
  issues: SonarIssue[];
  /** The only files the fix may change. The prompt names each one. */
  files: string[];
}

/** The chores a scan finds and triage decides on. */
export type ScoutedChore = SonarChore | DependencyChore;
export type Chore = ScoutedChore | GateChore;

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** A gate condition as "metric actual (threshold t)". */
export function conditionText(c: GateCondition): string {
  return `${c.metric} ${c.actual || "?"} (threshold ${c.threshold || "?"})`;
}

function blockText(b: DuplicatedBlock): string {
  return `${b.file}:${b.from}-${b.from + Math.max(b.size, 1) - 1}`;
}

/** The duplicated files and blocks, or the new issues, that a gate chore is about. */
export function gateDetails(chore: GateChore): string[] {
  if (chore.duplications.length > 0) {
    return [
      `Files with new duplicated lines on ${chore.branch}:`,
      ...chore.duplications.flatMap((f) => [
        `- ${f.file}: ${plural(f.newLines, "new duplicated line")}`,
        ...f.duplications.map((group) => `  - duplicated block: ${group.map(blockText).join(" = ")}`),
      ]),
    ];
  }
  return [`New issues on ${chore.branch}:`, ...chore.issues.map((i) => `- ${i.file}:${i.line ?? "?"} ${i.rule} ${i.message}`)];
}

/** One short line saying what the chore does, used in titles, logs and the report. */
export function choreWhat(chore: Chore): string {
  if (chore.kind === "dependency") return `upgrade ${chore.name} ${chore.current} -> ${chore.latest}`;
  if (chore.kind === "gate") return `fix the quality gate on ${chore.branch}: ${conditionText(chore.condition)}`;
  return `fix ${chore.rule} in ${chore.file} (${plural(chore.issues.length, "issue")})`;
}

/** The commit message and pull request title. */
export function choreTitle(chore: Chore): string {
  return `nightshift: ${choreWhat(chore)}`;
}

export function issueLines(chore: SonarChore): string {
  return chore.issues.map((i) => `- ${i.file}:${i.line ?? "?"} ${i.message}`).join("\n");
}

/** What the reviewer and the pull request body are told the chore is. */
export function choreBrief(chore: Chore): string {
  if (chore.kind === "dependency") {
    return `Upgrade ${chore.section} entry ${chore.name} from ${chore.current} to ${chore.latest} (${chore.bump} bump, package.json range ${chore.range}).`;
  }
  if (chore.kind === "gate") {
    return [`Failing quality gate condition on ${chore.branch}: ${conditionText(chore.condition)}`, ...gateDetails(chore), `Allowed files: ${chore.files.join(", ")}`].join("\n");
  }
  return `Rule: ${chore.rule} (${chore.ruleName})\nIssues:\n${issueLines(chore)}`;
}
