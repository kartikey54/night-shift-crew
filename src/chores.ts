import type { SonarIssue } from "./sonar.ts";

export type ChoreKind = "sonar" | "dependency";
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

export type Chore = SonarChore | DependencyChore;

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** One short line saying what the chore does, used in titles, logs and the report. */
export function choreWhat(chore: Chore): string {
  if (chore.kind === "dependency") return `upgrade ${chore.name} ${chore.current} -> ${chore.latest}`;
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
  return `Rule: ${chore.rule} (${chore.ruleName})\nIssues:\n${issueLines(chore)}`;
}
