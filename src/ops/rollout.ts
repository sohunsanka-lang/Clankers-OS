import type { Database } from "bun:sqlite";
import { type Fleet, derivedRepos, findRepo, kitOf, libraryOf } from "../fleet.ts";
import { short, table } from "../format.ts";
import { git, resolveRef } from "../git.ts";
import { type Action, type Plan, branchStamp, newId, prBody, savePlan } from "../plans.ts";
import { repoRow } from "../queries.ts";

export function planRollout(fleet: Fleet, db: Database, target: string, o: { clients?: string[] } = {}): Plan {
  const lib = libraryOf(fleet);
  const kit = kitOf(fleet);
  const libRef = resolveRef(lib.path, lib.ref);
  const kitRef = resolveRef(kit.path, kit.ref);
  const only = o.clients?.length ? new Set(o.clients.map((c) => findRepo(fleet, c).name)) : null;
  const isKit = target === "kit";
  const isSkill = !isKit && target !== "library";
  const repos: Plan["repos"] = { [lib.name]: libRef.sha, [kit.name]: kitRef.sha };
  const actions: Action[] = [];
  const rows: string[][] = [];
  const heldBack: string[] = [];
  const kitWarnings: string[] = [];
  for (const r of derivedRepos(fleet)) {
    if (only && !only.has(r.name)) continue;
    const row = repoRow(db, r.name);
    if (!row?.sha) continue;
    if (!r.github) { if (isKit ? row.kit_status : row.lock_commit) heldBack.push(`${r.name}: no GitHub remote, so no pull request can be opened`); continue; }
    if (isKit) {
      if (!row.kit_status) continue;
      if (row.kit_status === "current") { rows.push([r.name, row.kit_commit ?? "-", "already current"]); continue; }
      if (row.kit_status === "edited") kitWarnings.push(`${r.name}: its vendored kit was edited by hand; the sync would overwrite that (check with drift house-tokens / client ${r.name}). Included anyway: the kit is generated and must not be edited.`);
      repos[r.name] = row.sha;
      rows.push([r.name, row.kit_commit ?? "-", `to ${short(kitRef.sha)}`]);
      actions.push({
        repo: r.name, base: row.sha, branch: `forge/bump-kit-${branchStamp()}`,
        title: `Bump report kit to ${short(kitRef.sha)}`, label: "needs technical review",
        body: prBody({
          changed: `The vendored report kit (lib/report-kit) moves from ${row.kit_commit} to ${short(kitRef.sha)}, the kit's main. It is generated; nothing here is hand-written.`,
          couldBreak: "Reports render through the new kit, so pages can look different. Golden renders in the check show exactly what changed.",
          clients: r.client ?? r.name,
        }),
        steps: [
          { type: "kit-sync", kitSha: kitRef.sha, why: "the kit's main" },
          { type: "install-all", why: "the check typechecks the engines" },
          { type: "check", why: "golden renders and the kit check" },
        ],
      });
      continue;
    }
    if (!row.lock_commit) continue;
    if (isSkill && !(db.query("SELECT 1 FROM skill_copies WHERE repo = ? AND slug = ? AND pinned = 1").get(r.name, target))) continue;
    const notAtPin = (db.query("SELECT count(*) n FROM skill_copies WHERE repo = ? AND pinned = 1 AND lock_ok = 0").get(r.name) as { n: number }).n;
    if (row.lock_commit === libRef.sha && !notAtPin) { rows.push([r.name, short(row.lock_commit), "already current"]); continue; }
    const pinned = (db.query("SELECT slug FROM skill_copies WHERE repo = ? AND pinned = 1").all(r.name) as { slug: string }[]).map((x) => x.slug);
    const setup = row.lock_setup ? row.lock_setup.split(",") : [];
    const log = git(lib.path, ["log", "--oneline", "--no-merges", `${row.lock_commit}..${libRef.sha}`, "--", ...[...new Set([...pinned, ...setup])].map((s) => `skills/${s}`)]).out.trim().split("\n").filter(Boolean);
    repos[r.name] = row.sha;
    rows.push([r.name, short(row.lock_commit), `to ${short(libRef.sha)}: ${log.length} library commit(s) touch its skills${notAtPin ? `; ${notAtPin} pinned skill(s) not at the pin` : ""}`]);
    actions.push({
      repo: r.name, base: row.sha, branch: `forge/bump-library-${branchStamp()}`,
      title: `Bump library to ${short(libRef.sha)}`, label: "needs technical review",
      body: prBody({
        changed: `The pinned library skills (${pinned.map((s) => `\`${s}\``).join(", ")}${setup.length ? `; setup skills ${setup.join(", ")}` : ""}) move from ${short(row.lock_commit)} to ${short(libRef.sha)}.\n\nLibrary changes to these skills since the last pin:\n${log.slice(0, 15).map((l) => `- ${l}`).join("\n") || "- none (the bump only corrects the lock)"}${log.length > 15 ? `\n- and ${log.length - 15} more` : ""}`,
        couldBreak: "Reports built by these skills can change. Golden renders in the check show what changed.",
        clients: r.client ?? r.name,
      }),
      steps: [
        { type: "run", cmd: ["bun", "scripts/sync-skills.ts", "--commit", libRef.sha, "--from", lib.path], why: "re-sync every pinned skill (and setup skills) at the library's main" },
        { type: "install-all", why: "the check typechecks the engines" },
        { type: "check", why: `${r.name}'s gate` },
      ],
    });
  }
  const what = isKit ? `the report kit (${short(kitRef.sha)})` : isSkill ? `the library (${short(libRef.sha)}) to repos that pin ${target}` : `the library (${short(libRef.sha)})`;
  const plan: Plan = {
    id: newId("rollout", isKit ? "kit" : target, ...(o.clients ?? [])),
    kind: "rollout",
    created: new Date().toISOString(),
    title: `Roll out ${what}`,
    summary: rows.length ? table(["Repo", "Now", "Change"], rows) : "No repo matched.",
    heldBack,
    notes: [
      ...kitWarnings,
      isSkill ? `A bump re-syncs every pinned skill, not only ${target}: the lock records one library commit for all of them.` : "",
      "Pull requests are opened one repo at a time; apply stops at the first repo whose check fails.",
      isKit ? "" : "Repos that do not pin their skills yet are not included: run plan adopt-lock <repo> first.",
    ].filter(Boolean),
    repos, actions,
  };
  savePlan(fleet, plan);
  return plan;
}
