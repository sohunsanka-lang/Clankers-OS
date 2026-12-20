# Clankers Forge

A live map of the Clankers fleet, and safe plain-English operations on it.

The fleet is the skill library (Automations-for-Customers), the report kit (clankers-report-kit), the
templates and every client repo. Forge reads each one's `origin/main`, works out which version of every
skill, shared file and kit each repo has, and answers questions like "who is still on the old house
colours" or "is CSC up to date". It also plans changes (bring a client's fix back to the library, move a
client onto the skills lock, roll the library or the kit out) and, once you say yes, opens the pull
requests.

```
  You in Droid / Claude Code              You in a terminal
            |                                    |
   clankers-forge skill                    clankers CLI
            |                                    |
     MCP server (src/mcp.ts) ----------+---------+
                                       |
                               Forge core (Bun + TS)
                     +-----------------+------------------+
                     |                                    |
                  Indexer                           Plan -> Apply
     git fetch, read origin/main,          plan: changes nothing, saved to
     match every file to library           .forge/plans/<id>.json
     and kit history                       apply: worktree + forge/ branch,
                     |                     check, push, pull request
             .forge/map.sqlite                            |
                                              GitHub (you merge)
```

## Setup

```
bun install
bun run install-forge      # copies the skill into ~/.factory/skills and ~/.claude/skills,
                           # registers the clankers-forge MCP server with Droid and Claude Code
bun src/cli.ts index       # fetch every repo and build the map (about 15 seconds)
```

`fleet.json` is the registry: every repo, where it lives, its GitHub name, the client slug, words that
mark client-specific lines (`markers`), and the shared files to track with their master copy. Forge only
looks at repos listed there, so worktrees and branch folders never count as extra copies.

## Asking questions

In Droid or Claude Code, just ask ("which clients run weekly-exec-report?"). The skill picks the tool.
From a terminal:

| Command | What it answers |
| --- | --- |
| `index [--no-fetch]` | Refresh the map |
| `status` | Every repo: lock, library skills current/behind/edited, own skills, kit, old render code, shared files off master |
| `drift <skill or shared file>` | Every version and who has which |
| `where <skill>` | Repos running it, with configs and routines |
| `impact <shared file, skill or text>` | What a change would reach |
| `client <repo or slug>` | Everything about one client |
| `show <skill> [--section <heading>] [--client <repo>] [--file <path>] [--config]` | One section of a SKILL.md, or a client's config |

Words used throughout: **behind** is an untouched older library version (safe to update); **edited**
matches no library version (someone changed it by hand, and updating would lose that).

## Making changes

Every change is two steps. `plan ...` prints and saves a plan and changes nothing. `apply <id>` runs
exactly that plan.

| Plan | What it does |
| --- | --- |
| `plan backport <repo> <skill> [--ref <branch>] [--include <path,...>]` | Sorts every file of a client's copy: same, behind, fix, client setting, mixed, conflict, new file. Clean fixes are merged onto the library's current version and go to one library pull request. The rest is listed under "Held back" with what to do. |
| `plan adopt-lock <repo> [--accept-loss <skill,...>]` | Moves a hand-copied client onto `skills.lock.json`. A skill is pinned only if syncing it loses nothing the client has; adds the sync script, the lock check and a CI workflow that runs `bun run check`. |
| `plan rollout <library, kit or skill> [--clients a,b]` | One "Bump library" or "Bump report kit" pull request per repo, each running the repo's `bun run check`. |
| `plan onboard <repo> -- <args>` | Runs the repo's own onboard or scaffold script on a branch. |
| `plans`, `plan-show <id>` | Saved plans |
| `apply <id>` | Runs it |

Through MCP, `forge_apply` needs `confirm: true`, and the skill tells the agent to ask you first.

What apply always does:

- Refuses if any repo's `main` moved since the plan was made (make the plan again).
- Works in a fresh worktree under `.forge/worktrees/` on a `forge/...` branch. Your checked-out folders
  are never touched.
- Runs the plan's steps and the repo's `bun run check`. If the check fails, it runs the same check on
  the untouched `main` to say whether this change broke it or `main` already failed, keeps the worktree
  for a look, and stops before pushing. Later repos are skipped.
- Commits without any AI co-author line, pushes the branch, and opens a pull request with the four
  template headings and the `needs technical review` label (when the repo has it).
- Never merges, never pushes `main`, never force-pushes. You merge in GitHub.

## Tests

`bun run check` runs `tsc` and `bun test`. The tests build a small fleet of throwaway git repos in a
temp folder (a library with an unpushed local commit that must be ignored, a kit, a pinned template and
a client whose copy has a clean fix, a client setting, a conflict and a new file) and check version
matching, drift, backport sorting, every plan type, apply (with a fake push and pull request), and the
MCP tools. They never touch a real repo.

`bun run smoke-mcp` starts the real MCP server over stdio against the real fleet and calls a few tools.
It saves one backport plan and applies nothing.

## Limits worth knowing

- `forge_apply` runs inside the MCP call. A rollout across many repos (installs and checks per repo) can
  outlast the client's tool timeout; run big ones with `apply <id>` in a terminal.
- Library rollouts only reach repos that pin with a lock. Run `adopt-lock` first.
- `cruva-client` has no master in `fleet.json` yet, so `drift` shows versions without saying which is
  right. The library check proposed in Automations-for-Customers (`scripts/check-shared-libs.ts`)
  names `skills/weekly-exec-report/engine/lib/cruva/client.ts`; set it here too once that is agreed.
- A conflict in a backport is never resolved automatically. It is listed for a hand port.

## Next

- **Phase 2, account ops:** add shops, creators, samples, campaigns and GMV from the Cruva API to the
  map (shared Cruva client, paging rules, each client's own key), answer cross-client questions, and
  turn actions into drafts that need a confirmation per client.
- **Phase 3, team mode:** viewer, operator and owner roles that filter the MCP tools, and an audit log
  of every apply.
