import type { Database } from "bun:sqlite";
import { type Fleet, findRepo } from "../fleet.ts";
import { showFile } from "../git.ts";
import { type Plan, type Step, branchStamp, newId, prBody, savePlan } from "../plans.ts";
import { repoRow } from "../queries.ts";

/** A thin wrapper: run the repo's own onboard (or scaffold-client) script on a branch and open a pull request. */
export function planOnboard(fleet: Fleet, db: Database, repoQuery: string, args: string[]): Plan {
  const entry = findRepo(fleet, repoQuery);
  const row = repoRow(db, entry.name);
  if (!row?.sha) throw new Error(`${entry.name} is not indexed`);
  const pkg = JSON.parse(showFile(entry.path, row.sha, "package.json")?.toString("utf8") ?? "{}") as { scripts?: Record<string, string> };
  const script = pkg.scripts?.onboard ? "onboard" : pkg.scripts?.["scaffold-client"] ? "scaffold-client" : null;
  if (!script) throw new Error(`${entry.name} has no onboard or scaffold-client script`);
  if (!args.length) throw new Error(`pass the script's arguments after --, for example: plan onboard ${entry.name} -- --client <slug> --drop <intake-id>`);
  const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const slug = flag("--client") ?? flag("--slug") ?? "client";
  const steps: Step[] = [
    { type: "run", cmd: ["bun", "run", script, "--", ...args], why: `${entry.name}'s own ${script} script writes the client folder` },
    ...(pkg.scripts?.["check-client"] ? [{ type: "run" as const, cmd: ["bun", "run", "check-client", "--", "--client", slug], why: "the per-client gate" }] : []),
    { type: "install-all", why: "the check typechecks the engines" },
    { type: "check", why: `${entry.name}'s gate` },
  ];
  const plan: Plan = {
    id: newId("onboard", entry.client ?? entry.name, slug),
    kind: "onboard",
    created: new Date().toISOString(),
    title: `Onboard ${slug} in ${entry.name}`,
    summary: `Runs bun run ${script} -- ${args.join(" ")} in a fresh worktree of ${entry.name}, then the checks, then opens a pull request.`,
    heldBack: [],
    notes: [
      "Keys are not part of this: they go in the client's cloud environment or your local .env, never a commit.",
      `If ${script} needs a Cruva key, run it where the key is loaded; apply passes your environment through.`,
    ],
    repos: { [entry.name]: row.sha },
    actions: [{
      repo: entry.name, base: row.sha, branch: `forge/onboard-${slug}-${branchStamp()}`,
      title: `Onboard ${slug}`,
      body: prBody({
        changed: `Adds the ${slug} client folder, written by \`bun run ${script}\` (not copied from another client).`,
        couldBreak: "Nothing outside the new client folder, unless the script also updates the roster.",
        clients: slug,
      }),
      steps,
    }],
  };
  savePlan(fleet, plan);
  return plan;
}
