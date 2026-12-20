import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Fleet, type RepoEntry, kitOf } from "./fleet.ts";
import { type RunResult, fetchRepo, git, gitOut, hasRemote, resolveRef, run, showFile } from "./git.ts";
import { type Action, type ActionResult, type Plan, type Step, loadPlan, savePlan } from "./plans.ts";

export interface PrRequest { github: string; branch: string; title: string; body: string; label?: string; cwd: string }

export interface ApplyHooks {
  log: (m: string) => void;
  /** Push the branch; never main. */
  push: (worktree: string, branch: string) => RunResult;
  /** Open the pull request and return its URL. */
  openPr: (pr: PrRequest) => string;
  /** Fetch before comparing mains. Off in tests that have no network remote. */
  fetch: boolean;
}

export const ghHooks: ApplyHooks = {
  log: (m) => console.error(m),
  fetch: true,
  push: (wt, branch) => git(wt, ["push", "--set-upstream", "origin", `${branch}:${branch}`]),
  openPr: (pr) => {
    let label = pr.label;
    if (label) {
      const l = run(["gh", "label", "list", "-R", pr.github, "--search", label, "--json", "name", "--limit", "50"], pr.cwd);
      const names = l.ok ? (JSON.parse(l.out || "[]") as { name: string }[]).map((x) => x.name) : [];
      if (!names.includes(label)) label = undefined;
    }
    const bodyFile = join(pr.cwd, "..", `${pr.branch.replaceAll("/", "_")}.pr.md`);
    writeFileSync(bodyFile, pr.body);
    const r = run(["gh", "pr", "create", "-R", pr.github, "--base", "main", "--head", pr.branch, "--title", pr.title, "--body-file", bodyFile,
      ...(label ? ["--label", label] : [])], pr.cwd);
    rmSync(bodyFile, { force: true });
    if (!r.ok) throw new Error(`gh pr create failed: ${(r.err || r.out).trim()}`);
    return r.out.trim().split("\n").pop()!;
  },
};

const repoOf = (f: Fleet, name: string): RepoEntry => {
  const r = f.repos.find((x) => x.name === name);
  if (!r) throw new Error(`plan names ${name}, which is no longer in fleet.json`);
  return r;
};

function engineDirs(root: string): string[] {
  const out = existsSync(join(root, "package.json")) ? [root] : [];
  for (const top of ["skills", ".claude/skills"]) {
    const d = join(root, top);
    if (!existsSync(d)) continue;
    for (const s of readdirSync(d, { withFileTypes: true })) {
      if (!s.isDirectory()) continue;
      const e = join(d, s.name, "engine");
      if (existsSync(join(e, "package.json"))) out.push(e);
    }
  }
  for (const extra of ["dashboard"]) if (existsSync(join(root, extra, "package.json"))) out.push(join(root, extra));
  return out;
}

function installAll(wt: string): { ok: boolean; log: string } {
  const logs: string[] = [];
  for (const d of engineDirs(wt)) {
    const frozen = run(["bun", "install", "--frozen-lockfile"], d, { timeoutMs: 600_000 });
    // A lockfile that is out of date must not be rewritten in this pull request.
    const r = frozen.ok ? frozen : run(["bun", "install", "--no-save"], d, { timeoutMs: 600_000 });
    logs.push(`${d.slice(wt.length) || "/"}: ${r.ok ? "ok" : "FAILED"}`);
    if (!r.ok) return { ok: false, log: logs.join("\n") + "\n" + tail(r.err || r.out) };
  }
  return { ok: true, log: logs.join("\n") };
}

const tail = (s: string, n = 40) => s.trim().split("\n").slice(-n).join("\n");

function runStep(f: Fleet, plan: Plan, wt: string, s: Step, log: (m: string) => void): { ok: boolean; log: string } {
  switch (s.type) {
    case "write": {
      const p = join(wt, s.path);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, Buffer.from(s.base64, "base64"));
      return { ok: true, log: `wrote ${s.path}` };
    }
    case "copy": {
      const src = repoOf(f, s.fromRepo);
      for (const p of s.paths) {
        const b = showFile(src.path, s.fromSha, p);
        if (!b) return { ok: false, log: `${p} not found in ${s.fromRepo} @ ${s.fromSha}` };
        mkdirSync(dirname(join(wt, p)), { recursive: true });
        writeFileSync(join(wt, p), b);
      }
      return { ok: true, log: `copied ${s.paths.join(", ")}` };
    }
    case "scripts": {
      const file = join(wt, "package.json");
      const pkg = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { scripts?: Record<string, string> } : { scripts: {} };
      pkg.scripts ??= {};
      for (const [k, v] of Object.entries(s.add)) pkg.scripts[k] ??= v;
      if (s.appendToCheck) {
        const c = pkg.scripts.check;
        if (!c) pkg.scripts.check = s.appendToCheck;
        else if (!c.includes(s.appendToCheck)) pkg.scripts.check = `${c} && ${s.appendToCheck}`;
      }
      writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
      return { ok: true, log: "updated package.json scripts" };
    }
    case "run": {
      log(`  $ ${s.cmd.join(" ")}`);
      const r = run(s.cmd, wt, { timeoutMs: (s.timeoutSec ?? 900) * 1000 });
      return { ok: r.ok, log: tail(r.out + "\n" + r.err) };
    }
    case "kit-sync": {
      const kit = kitOf(f);
      const kwt = join(f.stateDir, "worktrees", plan.id, "_kit");
      rmSync(kwt, { recursive: true, force: true });
      gitOut(kit.path, ["worktree", "add", "--detach", kwt, s.kitSha]);
      try {
        const r = run(["bun", "scripts/sync-to.ts", wt], kwt, { timeoutMs: 300_000 });
        return { ok: r.ok, log: tail(r.out + "\n" + r.err) };
      } finally {
        git(kit.path, ["worktree", "remove", "--force", kwt]);
      }
    }
    case "install-all": return installAll(wt);
    case "check": {
      log("  $ bun run check");
      const r = run(["bun", "run", "check"], wt, { timeoutMs: (s.timeoutSec ?? 1800) * 1000 });
      return { ok: r.ok, log: tail(r.out + "\n" + r.err) };
    }
  }
}

/** On a failed check, run the same check on the untouched main, to say whose failure it is. */
function baseline(f: Fleet, plan: Plan, repo: RepoEntry, base: string): string {
  const bwt = join(f.stateDir, "worktrees", plan.id, `_baseline-${repo.name}`);
  rmSync(bwt, { recursive: true, force: true });
  gitOut(repo.path, ["worktree", "add", "--detach", bwt, base]);
  try {
    if (!installAll(bwt).ok) return "main could not even install its dependencies";
    return run(["bun", "run", "check"], bwt, { timeoutMs: 1_800_000 }).ok
      ? "main passes its check without this change, so this change broke it"
      : "main already fails its check without this change";
  } finally {
    git(repo.path, ["worktree", "remove", "--force", bwt]);
  }
}

function tick(body: string, checkPassed: boolean, testsRan: boolean): string {
  if (!checkPassed) return body;
  let b = body.replace("- [ ] `bun run check` passed", "- [x] `bun run check` passed");
  if (testsRan) b = b.replace("- [ ] Tests passed", "- [x] Tests passed (part of `bun run check`)");
  return b;
}

export function applyAction(f: Fleet, plan: Plan, a: Action, hooks: ApplyHooks): ActionResult {
  const repo = repoOf(f, a.repo);
  if (!a.branch.startsWith("forge/")) throw new Error(`refusing branch ${a.branch}: Forge only pushes forge/... branches`);
  if (!repo.github) return { repo: a.repo, ok: false, outcome: "skipped", detail: "no GitHub remote" };
  const wt = join(f.stateDir, "worktrees", plan.id, a.repo);
  rmSync(wt, { recursive: true, force: true });
  mkdirSync(dirname(wt), { recursive: true });
  gitOut(repo.path, ["worktree", "add", "-b", a.branch, wt, a.base]);
  const fail = (detail: string): ActionResult => ({ repo: a.repo, ok: false, outcome: "failed", detail, worktree: wt });
  let checked = false;
  for (const [i, s] of a.steps.entries()) {
    hooks.log(`${a.repo} step ${i + 1}/${a.steps.length}: ${s.type}`);
    const r = runStep(f, plan, wt, s, hooks.log);
    if (!r.ok) {
      const why = s.type === "check" ? ` ${baseline(f, plan, repo, a.base)}.` : "";
      return fail(`step ${i + 1} (${s.type}) failed.${why} The worktree is kept at ${wt} for a look.\n${r.log}`);
    }
    if (s.type === "check") checked = true;
  }
  git(wt, ["add", "-A", "--", ".", ":(exclude)**/node_modules/**"]);
  if (git(wt, ["diff", "--cached", "--quiet"]).ok) {
    git(repo.path, ["worktree", "remove", "--force", wt]);
    git(repo.path, ["branch", "-D", a.branch]);
    return { repo: a.repo, ok: true, outcome: "no-changes", detail: "the steps changed nothing" };
  }
  const c = git(wt, ["commit", "-q", "-m", a.title, "-m", `Planned and applied by Clankers Forge (plan ${plan.id}).`]);
  if (!c.ok) return fail(`commit failed: ${(c.err || c.out).trim()}`);
  if (a.branch === "main" || a.branch === "master") throw new Error("refusing to push to main");
  const p = hooks.push(wt, a.branch);
  if (!p.ok) return fail(`push failed: ${(p.err || p.out).trim()}`);
  const pkgCheck = existsSync(join(wt, "package.json")) ? (JSON.parse(readFileSync(join(wt, "package.json"), "utf8")).scripts?.check ?? "") as string : "";
  let url: string;
  try {
    url = hooks.openPr({ github: repo.github, branch: a.branch, title: a.title, body: tick(a.body, checked, /\btest\b|check:engines|check-engines/.test(pkgCheck)), ...(a.label ? { label: a.label } : {}), cwd: wt });
  } catch (e) {
    return fail(`branch ${a.branch} is pushed but the pull request did not open: ${(e as Error).message}`);
  }
  git(repo.path, ["worktree", "remove", "--force", wt]);
  git(repo.path, ["branch", "-D", a.branch]);
  return { repo: a.repo, ok: true, outcome: "pull-request", detail: "", url };
}

export function applyPlan(f: Fleet, id: string, hooks: ApplyHooks = ghHooks): Plan {
  const plan = loadPlan(f, id);
  if (plan.applied) throw new Error(`plan ${id} was already applied at ${plan.applied.at}; make a new plan`);
  if (!plan.actions.length) throw new Error(`plan ${id} has nothing to apply`);
  for (const [name, sha] of Object.entries(plan.repos)) {
    const r = repoOf(f, name);
    if (hooks.fetch && !r.ref && hasRemote(r.path)) fetchRepo(r.path);
    const now = resolveRef(r.path, r.ref).sha;
    if (now !== sha) throw new Error(`${name}'s main moved since the plan was made (${sha.slice(0, 7)} -> ${now.slice(0, 7)}). Make the plan again.`);
  }
  const results: ActionResult[] = [];
  for (const a of plan.actions) {
    const r = applyAction(f, plan, a, hooks);
    results.push(r);
    hooks.log(`${a.repo}: ${r.outcome}${r.url ? ` ${r.url}` : ""}`);
    if (!r.ok) {
      for (const rest of plan.actions.slice(plan.actions.indexOf(a) + 1)) results.push({ repo: rest.repo, ok: false, outcome: "skipped", detail: `stopped after ${a.repo} failed` });
      break;
    }
  }
  plan.applied = { at: new Date().toISOString(), results };
  savePlan(f, plan);
  return plan;
}
