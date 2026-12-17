import { headline, numberLines, pauseText, reportText, reportTime, safePrUrl, TABLE_HEAD, timelineParts, usageLines, USAGE_NOTE, type ReportFacts } from "./report-facts.ts";

const STYLE = `
:root{color-scheme:light dark;--bg:#f0f3f7;--panel:#fff;--text:#182336;--muted:#4d5b70;--border:#cfd8e5;--accent:#204e93;--chip:#e9f0ff;--good:#176243;--good-bg:#e0f5e9;--warn:#835012;--warn-bg:#fff2da}
@media(prefers-color-scheme:dark){:root{--bg:#101622;--panel:#1a2333;--text:#ecf1fb;--muted:#b3bed0;--border:#3b4960;--accent:#aacaff;--chip:#26395b;--good:#b0efd0;--good-bg:#1c4637;--warn:#ffdb9e;--warn-bg:#513825}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:1rem/1.6 system-ui,sans-serif;overflow-wrap:anywhere}
main{max-inline-size:71rem;margin:auto;padding:clamp(.85rem,4vw,3rem)}h1,h2,p{margin:0}h2{font-size:1.25rem;margin-block-end:.65rem}
a{color:var(--accent);text-underline-offset:.16em}a:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.hero,section{border:1px solid var(--border);border-radius:1rem;background:var(--panel);padding:clamp(.9rem,3vw,1.7rem)}
.hero{border-block-start:4px solid var(--accent);display:grid;gap:.65rem}section{margin-block-start:1rem}
.eyebrow{font-size:.82rem;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);font-weight:700}
h1{font-size:clamp(1.75rem,5vw,3rem);line-height:1.15;letter-spacing:-.035em}.muted,dt,time{color:var(--muted)}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr));gap:.65rem;margin:.6rem 0}
.metrics div{padding:.55rem .7rem;border:1px solid var(--border);border-radius:.65rem}dt{font-size:.85rem}dd{margin:0;font-weight:650}
.pill{display:inline-block;padding:.08rem .55rem;border-radius:999px;font-size:.79rem;font-weight:700;background:var(--chip);color:var(--accent);vertical-align:baseline}
.pill.good{background:var(--good-bg);color:var(--good)}.pill.warn{background:var(--warn-bg);color:var(--warn)}
.entries,.timeline,.stops{list-style:none;padding:0;margin:.5rem 0 0}.entries>li,.stops>li{padding:.55rem 0;border-block-end:1px solid var(--border)}.entries>li:last-child,.stops>li:last-child{border:0}
.story-note{display:block;color:var(--muted);font-size:.92em}.entries .pill{margin-inline-start:.35rem}
.scroll{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:.92rem}th,td{padding:.55rem .65rem;border-block-end:1px solid var(--border);text-align:left;vertical-align:top}th{color:var(--muted)}th:first-child,td:first-child{white-space:nowrap}
.timeline{border-inline-start:2px solid var(--border);margin-inline-start:.35rem}.timeline li{position:relative;padding:.45rem 0 .45rem 1rem}.timeline li::before{content:'';position:absolute;inset-inline-start:-.32rem;inset-block-start:1rem;width:.55rem;height:.55rem;border-radius:100%;background:var(--accent)}
audio{inline-size:min(100%,28rem)}time{font-variant-numeric:tabular-nums;font-size:.85rem}.timeline time{margin-inline-end:.45rem}.timeline p{margin-block-start:.15rem}
@media(max-width:42rem){.scroll:focus-visible{outline:2px solid var(--accent)}table{min-width:35rem}}
`;

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function e(text: string): string {
  return escapeHtml(reportText(text));
}

function link(label: string, url: string): string {
  const href = safePrUrl(url);
  return href ? `<a href="${e(href)}">${e(label)}</a>` : e(label);
}

function pill(text: string, tone: "" | "good" | "warn" = ""): string {
  return `<span class="pill${tone ? ` ${tone}` : ""}">${e(text)}</span>`;
}

function list(items: string[], className = "entries"): string {
  return items.length === 0 ? '<p class="muted">Nothing recorded.</p>' : `<ul class="${className}">${items.map((i) => `<li>${i}</li>`).join("")}</ul>`;
}

function metrics(lines: [string, string][]): string {
  return `<dl class="metrics">${lines.map(([key, value]) => `<div><dt>${e(key)}</dt><dd>${e(value)}</dd></div>`).join("")}</dl>`;
}

function mergedTable(f: ReportFacts): string {
  if (f.mergedRows.length === 0) return '<p class="muted">Nothing recorded.</p>';
  const rows = f.mergedRows.map((r) => `<tr><td>${link(r.pr, r.url)}</td><td>${e(r.what)}<span class="story-note">${e(r.change)}</span><span class="story-note">${e(r.verification)}</span></td><td>${e(r.lines)}</td><td>${e(r.tests)}</td><td>${pill(r.gate, r.gate === "OK" ? "good" : "")}</td><td>${e(r.reviewer)}</td></tr>`);
  const head = TABLE_HEAD.map((h) => `<th>${h}</th>`).join("");
  return `<div class="scroll" role="region" aria-label="Merged pull requests" tabindex="0"><table><thead><tr>${head}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
}

function timeline(lines: string[]): string {
  if (lines.length === 0) return '<p class="muted">No key log lines recorded.</p>';
  const items = lines.map((line) => {
    const { at, role, message } = timelineParts(line);
    const meta = at ? `<time datetime="${at.replace(" ", "T")}">${at}</time>${pill(role)}` : "";
    return `<li>${meta}<p>${e(message)}</p></li>`;
  });
  return `<ol class="timeline">${items.join("")}</ol>`;
}

const BAR_STYLE = `.night-bar{position:relative;height:1.1rem;margin:1rem .3rem;border-bottom:2px solid currentColor}.tick{position:absolute;bottom:-2px;height:1.1rem;width:3px;background:#dc4260}.tick.merged{background:#239760}.tick.needs_human,.tick.review_rejected{background:#bf8019}`;

function nightBar(f: ReportFacts): string {
  if (!f.ticks.length) return "";
  const marks = f.ticks.map(({ position, status, label }) => `<span class="tick ${e(status)}" style="left:${position.toFixed(2)}%" title="${e(label)}"></span>`).join("");
  return `<div class="night-bar" role="img" aria-label="Chore outcomes: ${e(f.ticks.map((tick) => tick.label).join("; "))}">${marks}</div><p class="muted">Green: merged. Amber: needs review. Red: failed.</p>`;
}

function section(title: string, content: string): string {
  return `<section><h2>${title}</h2>${content}</section>`;
}

function voiceNote(audioFile: string | undefined): string {
  return audioFile === undefined ? "" : `<audio controls preload="none" src="${e(audioFile)}" aria-label="Morning voice note"></audio>`;
}

/** `audioFile` is the voice note file name next to the report, when one was rendered. */
export function renderHtml(f: ReportFacts, greeting: string, audioFile?: string): string {
  const needs = list(f.needsYou.map((r) => `${link(r.pr, r.url)} ${e(r.what)} ${pill("Needs you", "warn")}<span class="story-note">${e(r.why)}</span><span class="story-note">${e(r.change)}</span><span class="story-note">${e(r.verification)}</span>`));
  const skips = list(f.skipGroups.map((g) => `${pill(String(g.choreIds.length))} ${e(g.reason)}<span class="story-note">${g.choreIds.map(e).join(", ")}</span>`));
  const pauses = list(f.rateLimitPauses.map((p) => `<time>${reportTime(p.at)}</time> ${e(pauseText(p))}`));
  const failures = list(f.failures.map((r) => `<time>${reportTime(r.at)}</time> ${e(r.text)}`), "stops");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>Morning report: ${e(f.shiftId)}</title><style>${STYLE}${BAR_STYLE}</style></head><body><main>`,
    `<header class="hero"><p class="eyebrow">Night Shift / Morning report</p><h1>${e(headline(f))}</h1><p class="muted">${e(f.shiftId)}</p><p>${e(greeting)}</p>${voiceNote(audioFile)}</header>`,
    section("The numbers", metrics(numberLines(f))),
    section("Cost", `${metrics(usageLines(f))}<p class="muted">${USAGE_NOTE}</p>${f.rateLimitPauses.length ? pauses : ""}`),
    section("Needs you", needs),
    section("Merged while you slept", mergedTable(f)),
    section("Left alone on purpose", skips),
    section("What went wrong", failures),
    section("Timeline", nightBar(f) + timeline(f.timeline)),
    "</main></body></html>",
    "",
  ].join("\n");
}
