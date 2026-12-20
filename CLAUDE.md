# Clankers-OS: Clankers Forge

A live map of the Clankers fleet (the skill library, the report kit, the template and every client
repo) and plain-English operations on it. Used through Droid or Claude Code (the `clankers-forge`
MCP server and skill) or the `clankers` CLI. Read `README.md` for the commands.

## Rules

- **Bun + TypeScript only.**
- **Reads come from each repo's `origin/main`**, never the working folder, so worktrees and
  half-finished branches never count as the fleet. A repo with no remote names its `ref` in
  `fleet.json`.
- **Plan first, apply second.** Every operation that changes a repo writes a plan to
  `.forge/plans/<id>.json` and changes nothing. `apply <id>` runs exactly that plan, and refuses if
  any repo's `main` moved since the plan was made.
- **Apply never touches a checked-out folder.** It works in a fresh worktree under
  `.forge/worktrees/`, on a `forge/...` branch, and ends in a pull request.
- **Never merge, never push to `main`, never force-push.** The owner merges in GitHub. Pull
  requests use the four headings of the target repo's template. A change to a shared skill carries
  the label `needs technical review`.
- **No AI co-author trailers on commits** (the house rule in every Clankers repo).
- **Secrets:** Forge never reads or prints a key. Commands it runs in a client repo load keys the
  way that repo already does.
- **Tests build their own git repos** in a temp folder. Never point a test at a real repo.

## Gate

`bun run check` = `tsc --noEmit` + `bun test`.
