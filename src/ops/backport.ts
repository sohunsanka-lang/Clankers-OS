import type { Database } from "bun:sqlite";
import { type Fleet, findRepo, libraryOf } from "../fleet.ts";
import { list, short, table } from "../format.ts";
import { type Plan, type Step, branchStamp, newId, prBody, savePlan } from "../plans.ts";
import { type CopyAnalysis, type FileVerdict, analyzeCopy, verdictCounts } from "./analyze.ts";

export function renderAnalysis(a: CopyAnalysis, showAll = false): string {
  const n = verdictCounts(a);
  const rows = a.files.filter((f) => showAll || (f.verdict !== "same" && f.verdict !== "behind"))
    .map((f) => [f.libPath.replace(`skills/${a.slug}/`, ""), f.verdict, f.detail + (f.markerLines.length ? `; client-specific: ${list(f.markerLines.map((l) => l.trim().slice(0, 50)), 2)}` : "")]);
  return [
    `${a.repo}'s ${a.slug} (${a.root} @ ${short(a.sha)}) against the library @ ${short(a.libSha)}:`,
    `${n.same} same, ${n.behind} behind, ${n.fix} fixes, ${n.setting} client settings, ${n.mixed} mixed, ${n.conflict} conflicts, ` +
      `${n["client-file"]} client files, ${n["new-file"]} new files; ${a.libraryOnly.length} library files the copy lacks.`,
    rows.length ? "\n" + table(["File", "Verdict", "Detail"], rows) : "",
  ].join("\n");
}

const isTest = (p: string) => /(^|\/)(tests?|__tests__)\/|\.test\.[a-z]+$/.test(p);

const matchesInclude = (f: FileVerdict, include: string[], slug: string) =>
  include.some((p) => f.libPath === p || f.libPath === `skills/${slug}/${p}` || f.path === p);

export function planBackport(fleet: Fleet, db: Database | null, repoQuery: string, slug: string, o: { ref?: string; include?: string[] } = {}): Plan {
  const entry = findRepo(fleet, repoQuery);
  if (entry.kind === "library") throw new Error("backport reads a client or template copy; the library is where it goes");
  const lib = libraryOf(fleet);
  const a = analyzeCopy(fleet, db, entry, slug, o.ref ? { ref: o.ref } : {});
  const include = o.include ?? [];
  const wanted = a.files.filter((f) =>
    f.verdict === "fix" ||
    ((f.verdict === "mixed" || f.verdict === "new-file") && matchesInclude(f, include, slug)));
  // A test change in a copy whose code is partly held back most likely tests that code, so it would not
  // compile in the library without it.
  const heldCode = a.files.filter((f) => !wanted.includes(f) && !isTest(f.libPath) && ["mixed", "conflict", "new-file"].includes(f.verdict));
  const take = wanted.filter((f) => !(isTest(f.libPath) && f.verdict === "fix" && heldCode.length && !matchesInclude(f, include, slug)));
  const heldBack = a.files.filter((f) => !take.includes(f) && !["same", "behind"].includes(f.verdict)).map((f) => {
    const p = f.libPath.replace(`skills/${slug}/`, "");
    switch (f.verdict) {
      case "fix": return `${p}: a test change, and ${heldCode.length} code file(s) of this copy are held back, so it most likely tests code the library does not have yet; port it with them, or re-plan with --include ${p}`;
      case "setting": case "client-file": return `${p}: client-specific (${f.verdict}); it belongs in ${entry.name}'s config, not the library`;
      case "mixed": return `${p}: mixes a fix with client-specific lines; read the diff, then re-plan with --include ${p} if the whole change should go in`;
      case "conflict": return `${p}: ${f.detail}; port it by hand`;
      default: return `${p}: a file the library never had; re-plan with --include ${p} to add it`;
    }
  });
  const steps: Step[] = take.map((f) => ({
    type: "write", path: f.libPath, base64: (f.merged ?? f.client!).toString("base64"),
    why: f.verdict === "new-file" ? "new file from the client copy" : f.detail,
  }));
  if (steps.length) {
    steps.push({ type: "install-all", why: "the library's check typechecks and tests every engine" });
    steps.push({ type: "check", why: "the library's gate" });
  }
  const fileList = take.map((f) => `- \`${f.libPath.replace(`skills/${slug}/`, "")}\`: ${f.verdict === "new-file" ? "new file" : `${f.added} lines added, ${f.removed} removed`}`).join("\n");
  const plan: Plan = {
    id: newId("backport", entry.client ?? entry.name, slug),
    kind: "backport",
    created: new Date().toISOString(),
    title: `Bring ${entry.name}'s fixes to ${slug} back into the library`,
    summary: renderAnalysis(a),
    heldBack,
    notes: [
      ...(o.ref ? [`Read from ${entry.name} branch ${o.ref}, not its main.`] : []),
      "If a fix changes what the skill does, update skills/INDEX.md and RUBRIC.md in the same pull request (library rule).",
      "Clients get these fixes only when they sync: run plan rollout library after this merges.",
    ],
    repos: { [lib.name]: a.libSha },
    actions: steps.length ? [{
      repo: lib.name, base: a.libSha,
      branch: `forge/backport-${(entry.client ?? entry.name).toLowerCase()}-${slug}-${branchStamp()}`,
      title: `${slug}: bring back ${take.length} fix${take.length === 1 ? "" : "es"} from ${entry.name}`,
      label: "needs technical review",
      body: prBody({
        changed: `${entry.name} fixed its copy of \`${slug}\` without the library getting the fix. This brings ${take.length} file${take.length === 1 ? "" : "s"} back so every client gets them on its next sync. Each change was merged onto the library's current version.\n\n${fileList}`,
        couldBreak: `Every client that syncs \`${slug}\` gets these changes on its next bump. Client-specific lines were left out; see the held-back list in plan \`${"PLAN_ID"}\`.`,
        clients: `None directly (shared skill). The changes came from ${entry.name}${o.ref ? ` branch \`${o.ref}\`` : ""} @ ${short(a.sha)}.`,
      }),
      steps,
    }] : [],
  };
  plan.actions.forEach((x) => { x.body = x.body.replace("PLAN_ID", plan.id); });
  savePlan(fleet, plan);
  return plan;
}
