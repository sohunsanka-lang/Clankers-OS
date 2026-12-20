import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fleet } from "./fleet.ts";
import { short } from "./format.ts";

export type Step =
  | { type: "write"; path: string; base64: string; why: string }
  | { type: "copy"; fromRepo: string; fromSha: string; paths: string[]; why: string }
  | { type: "scripts"; add: Record<string, string>; appendToCheck?: string; why: string }
  | { type: "run"; cmd: string[]; why: string; timeoutSec?: number }
  | { type: "kit-sync"; kitSha: string; why: string }
  | { type: "install-all"; why: string }
  | { type: "check"; why: string; timeoutSec?: number };

export interface Action {
  repo: string;
  /** The commit the branch starts from: the repo's main when the plan was made. */
  base: string;
  branch: string;
  title: string;
  body: string;
  label?: string;
  steps: Step[];
}

export interface ActionResult {
  repo: string;
  ok: boolean;
  outcome: "pull-request" | "no-changes" | "failed" | "skipped";
  detail: string;
  url?: string;
  worktree?: string;
}

export interface Plan {
  id: string;
  kind: "backport" | "adopt-lock" | "rollout" | "onboard";
  created: string;
  title: string;
  /** What the plan found, in plain words, shown before anything is applied. */
  summary: string;
  /** Things the plan leaves out, and why. */
  heldBack: string[];
  notes: string[];
  /** Every repo whose main the plan read, at the commit it read. apply refuses if any moved. */
  repos: Record<string, string>;
  actions: Action[];
  applied?: { at: string; results: ActionResult[] };
}

export function newId(kind: string, ...parts: string[]): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const slug = parts.filter(Boolean).join("-").toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 48);
  return `${kind}-${slug}-${stamp}`;
}

export const branchStamp = () => new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);

const dir = (f: Fleet) => join(f.stateDir, "plans");

/** Saves a plan. A new plan never overwrites another: its id gets a suffix if the name is taken. */
export function savePlan(f: Fleet, p: Plan): string {
  mkdirSync(dir(f), { recursive: true });
  if (!p.applied) {
    const base = p.id;
    for (let n = 2; existsSync(join(dir(f), `${p.id}.json`)); n++) p.id = `${base}-${n}`;
  }
  const file = join(dir(f), `${p.id}.json`);
  writeFileSync(file, JSON.stringify(p, null, 2) + "\n");
  return file;
}

export function loadPlan(f: Fleet, id: string): Plan {
  const file = join(dir(f), `${id.replace(/\.json$/, "")}.json`);
  if (!existsSync(file)) throw new Error(`no saved plan "${id}" (list them with: plans)`);
  return JSON.parse(readFileSync(file, "utf8")) as Plan;
}

export function listPlans(f: Fleet): Plan[] {
  if (!existsSync(dir(f))) return [];
  return readdirSync(dir(f)).filter((n) => n.endsWith(".json")).map((n) => JSON.parse(readFileSync(join(dir(f), n), "utf8")) as Plan)
    .sort((a, b) => b.created.localeCompare(a.created));
}

export function describeStep(s: Step): string {
  switch (s.type) {
    case "write": return `write ${s.path} (${s.why})`;
    case "copy": return `copy ${s.paths.join(", ")} from ${s.fromRepo} @ ${short(s.fromSha)} (${s.why})`;
    case "scripts": return `package.json: add ${Object.keys(s.add).join(", ")}${s.appendToCheck ? `; add "${s.appendToCheck}" to check` : ""} (${s.why})`;
    case "run": return `run ${s.cmd.join(" ")} (${s.why})`;
    case "kit-sync": return `vendor the report kit @ ${short(s.kitSha)} into lib/report-kit (${s.why})`;
    case "install-all": return `bun install at the root and in every engine (${s.why})`;
    case "check": return `bun run check (${s.why})`;
  }
}

export function renderPlan(p: Plan): string {
  const out = [`Plan ${p.id}`, p.title, "", p.summary];
  if (p.heldBack.length) out.push("", "Held back:", ...p.heldBack.map((h) => `- ${h}`));
  if (p.notes.length) out.push("", "Notes:", ...p.notes.map((n) => `- ${n}`));
  if (!p.actions.length) out.push("", "Nothing to apply.");
  for (const a of p.actions) {
    out.push("", `Pull request in ${a.repo}: "${a.title}"${a.label ? ` [${a.label}]` : ""}`, `  branch ${a.branch} from ${short(a.base)}`);
    a.steps.forEach((s, i) => out.push(`  ${i + 1}. ${describeStep(s)}`));
  }
  if (p.applied) {
    out.push("", `Applied ${p.applied.at}:`, ...p.applied.results.map((r) => `- ${r.repo}: ${r.outcome}${r.url ? ` ${r.url}` : ""}${r.detail ? ` (${r.detail})` : ""}`));
  } else if (p.actions.length) {
    out.push("", `Nothing has changed yet. To run it: apply ${p.id}`);
  }
  return out.join("\n");
}

/** The four headings every Clankers pull request starts with. */
export function prBody(o: { changed: string; couldBreak: string; clients: string; extra?: string }): string {
  return [
    "## What changed", o.changed, "",
    "## What could break", o.couldBreak, "",
    "## Which clients it touches", o.clients, "",
    "## Checks", "- [ ] `bun run check` passed", "- [ ] Tests passed", "",
    o.extra ?? "",
  ].join("\n").trimEnd() + "\n";
}
