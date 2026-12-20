import type { Database } from "bun:sqlite";
import { type Fleet, findRepo, kitOf, libraryOf } from "../fleet.ts";
import { short, table } from "../format.ts";
import { lsTree, resolveRef } from "../git.ts";
import { type Plan, type Step, branchStamp, newId, prBody, savePlan } from "../plans.ts";
import { repoRow } from "../queries.ts";
import { analyzeCopy, verdictCounts } from "./analyze.ts";

const WORKFLOW = `name: check
on:
  pull_request:
  push:
    branches: [main]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - name: bun run check
        run: bun run check
`;

export function planAdoptLock(fleet: Fleet, db: Database, repoQuery: string, o: { acceptLoss?: string[] } = {}): Plan {
  const entry = findRepo(fleet, repoQuery);
  if (entry.kind === "library" || entry.kind === "kit") throw new Error("adopt-lock is for template and client repos");
  const row = repoRow(db, entry.name);
  if (!row?.sha) throw new Error(`${entry.name} is not indexed`);
  if (row.lock_commit) throw new Error(`${entry.name} already pins its skills (${short(row.lock_commit)}); use plan rollout`);
  const lib = libraryOf(fleet);
  const kit = kitOf(fleet);
  const libRef = resolveRef(lib.path, lib.ref);
  const kitRef = resolveRef(kit.path, kit.ref);
  const template = fleet.repos.find((r) => r.kind === "template" && r.name === "TTS-Automations-Template") ?? fleet.repos.find((r) => r.kind === "template");
  if (!template) throw new Error("adopt-lock copies sync-skills.ts from a template repo; none in the fleet");
  const tRef = resolveRef(template.path, template.ref);

  const slugs = (db.query("SELECT DISTINCT slug FROM skill_copies WHERE repo = ? AND in_library = 1 AND root LIKE 'skills/%' ORDER BY slug").all(entry.name) as { slug: string }[]).map((r) => r.slug);
  const accept = new Set(o.acceptLoss ?? []);
  const safe: string[] = [];
  const held: string[] = [];
  const rows: (string | number)[][] = [];
  for (const slug of slugs) {
    const a = analyzeCopy(fleet, db, entry, slug);
    const n = verdictCounts(a);
    const loss = n.fix + n.mixed + n.conflict + n.setting + n["client-file"] + n["new-file"];
    const ok = loss === 0 || accept.has(slug);
    rows.push([slug, n.same, n.behind, n.fix, n.setting + n["client-file"], n.mixed + n.conflict, n["new-file"], ok ? (loss ? "pin (loss accepted)" : "pin") : "backport first"]);
    if (ok) safe.push(slug);
    else held.push(`${slug}: syncing would overwrite ${loss} file(s) only ${entry.name} has (${n.fix} fixes, ${n.setting + n["client-file"]} client settings/files, ${n.mixed + n.conflict} mixed or conflicting, ${n["new-file"]} new). Run plan backport ${entry.name} ${slug}, move client settings into config, then re-plan; or pass --accept-loss ${slug}.`);
  }
  const hasSync = lsTree(entry.path, row.sha, ["scripts/sync-skills.ts"]).length > 0;
  const steps: Step[] = [];
  if (safe.length) {
    if (!hasSync) steps.push({ type: "copy", fromRepo: template.name, fromSha: tRef.sha, paths: ["scripts/sync-skills.ts"], why: "the sync script every pinned repo uses" });
    steps.push({ type: "scripts", add: { "sync-skills": "bun scripts/sync-skills.ts", "check-skills-lock": "bun scripts/sync-skills.ts --check" }, appendToCheck: "bun scripts/sync-skills.ts --check", why: "the check fails when a pinned skill is edited by hand" });
    steps.push({ type: "run", cmd: ["bun", "scripts/sync-skills.ts", "--commit", libRef.sha, "--from", lib.path, ...safe], why: `pin ${safe.length} skill(s) to the library's main` });
    if (row.kit_status) steps.push({ type: "kit-sync", kitSha: kitRef.sha, why: "bring the vendored report kit to the kit's main" });
    if (!row.ci_runs_check) steps.push({ type: "write", path: ".github/workflows/forge-check.yml", base64: Buffer.from(WORKFLOW).toString("base64"), why: "no workflow runs bun run check yet, so drift would only be caught locally" });
    steps.push({ type: "install-all", why: "the check typechecks the engines" });
    steps.push({ type: "check", why: `${entry.name}'s gate, now including the lock check` });
  }
  const plan: Plan = {
    id: newId("adopt-lock", entry.client ?? entry.name),
    kind: "adopt-lock",
    created: new Date().toISOString(),
    title: `Pin ${entry.name}'s library skills with skills.lock.json`,
    summary: [
      `${entry.name} has ${slugs.length} skill(s) that also live in the library. A skill is pinned only when syncing it loses nothing ${entry.name} has.`,
      "", table(["Skill", "Same", "Behind", "Fixes", "Client settings", "Mixed/conflict", "New files", "Decision"], rows),
    ].join("\n"),
    heldBack: held,
    notes: [
      row.legacy_render ? `Old render code (${row.legacy_render}) stays: engines still import it. Retire it per engine once each renders through lib/report-kit.` : "",
      !row.check_script ? `${entry.name} has no check script; the plan adds one that runs only the lock check.` : "",
      "Skills that exist only in this repo are not touched.",
    ].filter(Boolean),
    repos: { [entry.name]: row.sha, [lib.name]: libRef.sha, [kit.name]: kitRef.sha, [template.name]: tRef.sha },
    actions: steps.length ? [{
      repo: entry.name, base: row.sha,
      branch: `forge/adopt-lock-${branchStamp()}`,
      title: `Pin ${safe.length} library skill${safe.length === 1 ? "" : "s"} to ${short(libRef.sha)}`,
      label: "needs technical review",
      body: prBody({
        changed: `These skills now come from the skill library at one pinned commit (${short(libRef.sha)}) instead of hand-copied versions: ${safe.map((s) => `\`${s}\``).join(", ")}. A fix is made once in the library and arrives here as a "Bump library" pull request. \`bun run check\` now fails if a pinned skill is edited here by hand.${row.kit_status ? ` The vendored report kit moves to ${short(kitRef.sha)}.` : ""}`,
        couldBreak: "Pinned skills move to the library's current version, so their reports can change. Every file this repo had that the library lacks was checked first: a skill is only pinned if syncing loses nothing.",
        clients: entry.client ?? entry.name,
      }),
      steps,
    }] : [],
  };
  savePlan(fleet, plan);
  return plan;
}
