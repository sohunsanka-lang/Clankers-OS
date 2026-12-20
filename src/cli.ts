#!/usr/bin/env bun
import { runOp } from "./ops/cli-ops.ts";
import { client, drift, impact, show, status, where } from "./queries.ts";
import { describeIndex, loadFleet, mapFor, reindex } from "./session.ts";

const USAGE = `clankers: a live map of the Clankers fleet

Read (from each repo's origin/main):
  index [--no-fetch]                 fetch every repo and rebuild the map
  status                             every repo: lock, skills current/behind/edited, kit, old render code
  drift <skill|shared-file>          every version of a skill or shared file and who has it
  where <skill>                      the repos running a skill, its configs and routines
  impact <shared-file|skill|text>    what a change would reach
  client <repo|client>               everything about one client repo
  show <skill> [--section <heading>] [--client <repo>] [--file <path>] [--full] [--config]

Change (plan first; nothing changes until apply):
  plan backport <repo> <skill> [--ref <branch>] [--include <path,...>]
  plan adopt-lock <repo> [--accept-loss <skill,...>]
  plan rollout <library|kit|skill> [--clients <repo,...>]
  plan onboard <repo> -- <args for the repo's onboard or scaffold-client script>
  plans                              saved plans
  plan-show <id>                     one saved plan
  apply <id>                         run a saved plan: worktree, branch, check, push, pull request

Shared files: see fleet.json sharedLibs (paging, slack, run-record, cruva-client, house-tokens, legacy-house-tokens).`;

export function parseArgs(argv: string[]): { pos: string[]; flags: Record<string, string | true>; rest: string[] } {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  const dd = argv.indexOf("--");
  const rest = dd >= 0 ? argv.slice(dd + 1) : [];
  const main = dd >= 0 ? argv.slice(0, dd) : argv;
  for (let i = 0; i < main.length; i++) {
    const a = main[i]!;
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const key = a.slice(2);
    const next = main[i + 1];
    if (next !== undefined && !next.startsWith("--")) { flags[key] = next; i++; } else flags[key] = true;
  }
  return { pos, flags, rest };
}

const str = (v: string | true | undefined) => (typeof v === "string" ? v : undefined);
const csv = (v: string | true | undefined) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);

async function main(argv: string[]): Promise<number> {
  const { pos, flags, rest } = parseArgs(argv);
  const [cmd, a, b, c] = pos;
  if (!cmd || cmd === "help" || flags.help) { console.log(USAGE); return 0; }
  const fleet = loadFleet();
  const need = (v: string | undefined, what: string) => { if (!v) throw new Error(`missing ${what}\n\n${USAGE}`); return v; };
  switch (cmd) {
    case "index": {
      const fetch = !flags["no-fetch"];
      console.log(describeIndex(reindex(fleet, fetch, (m) => console.error(m)), fetch));
      return 0;
    }
    case "status": console.log(status(mapFor(fleet))); return 0;
    case "drift": console.log(drift(mapFor(fleet), fleet, need(a, "<skill|shared-file>"))); return 0;
    case "where": console.log(where(mapFor(fleet), need(a, "<skill>"))); return 0;
    case "impact": console.log(impact(mapFor(fleet), fleet, need(a, "<target>"))); return 0;
    case "client": console.log(client(mapFor(fleet), fleet, need(a, "<repo|client>"))); return 0;
    case "show": {
      const o = {
        ...(str(flags.section) ? { section: str(flags.section)! } : {}),
        ...(str(flags.client) ? { client: str(flags.client)! } : {}),
        ...(str(flags.file) ? { file: str(flags.file)! } : {}),
        full: !!flags.full, config: !!flags.config,
      };
      console.log(show(mapFor(fleet), fleet, need(a, "<skill>"), o));
      return 0;
    }
    default:
      return runOp(fleet, cmd, [a, b, c], flags, rest, { str, csv });
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e: Error) => { console.error(e.message); process.exit(1); });
}
