---
name: clankers-forge
description: Answer questions about the Clankers fleet (the skill library, the report kit, the template and every client repo) and run fleet changes safely, through the clankers-forge MCP tools. Use when Sohun asks which clients run a skill or what version they have, why a client's copy differs from the library, what a change would reach, what's behind or drifted, or asks to bring a client's fix back to the library, move a client onto the skills lock, roll the library, the kit or a skill out to clients, or onboard a shop. Examples: "who's still on the old house colors", "is CSC up to date", "bring CSC's exec report fix back to the library", "roll the weekly-exec-report fix to everyone", "bump the kit everywhere".
---

# Clankers Forge

Forge keeps a map of the Clankers fleet built from each repo's `origin/main` (never a working folder or a
branch). It answers questions from that map, and makes changes in two steps: a **plan** that changes
nothing, then an **apply** that opens pull requests, only after Sohun says yes.

Tools come from the `clankers-forge` MCP server. The same commands exist as a CLI:
`bun /Users/sohun/projects/Clankers-OS/src/cli.ts <command>` (run `help` for the list).

## Words to use with Sohun

Explain in plain English and keep the fleet words consistent:

- **library**: Automations-for-Customers, the master copy of every skill.
- **kit**: clankers-report-kit, the rendering kit vendored into `lib/report-kit/`.
- **lock**: `skills.lock.json`, which pins a repo's skills to one library commit.
- **behind**: an untouched copy of an older library version. Safe to update.
- **edited**: a copy that matches no library version, so someone changed it by hand. Updating it would lose that change.
- **shared file**: code every engine carries a copy of (paging, slack, run-record, cruva-client, house-tokens).

Use ASCII diagrams, never Mermaid (it doesn't render for him).

## Questions: pick the tool

| He asks | Tool |
| --- | --- |
| How's the fleet / who's behind / who uses the lock | `forge_status` |
| Every version of a skill or shared file, and who has which | `forge_drift` |
| Which clients run a skill, with configs and routines | `forge_where` |
| What would changing X reach (a shared file, a skill, any text) | `forge_impact` |
| Everything about one client | `forge_client` |
| What a skill says, or a client's config for it | `forge_show` (outline first, then one `section`) |

`forge_status` shows when the map was built. If it was built without fetching, or more than a few hours
ago, or he says something just merged, run `forge_index` first (about 15 seconds).

Read SKILL.md files with `forge_show` one section at a time instead of loading whole files.

## Changes: plan, show, wait for yes, apply

1. Make the plan with the matching tool:
   - "bring CSC's fix back to the library" -> `forge_plan_backport` (add `ref` when the fix is on a branch)
   - "move CSC onto the lock" -> `forge_plan_adopt_lock`
   - "roll X out to everyone / to A and B" -> `forge_plan_rollout` with `library`, `kit` or a skill slug, and `clients` to narrow it
   - "set up a new shop" -> `forge_plan_onboard`
2. Show him the plan in plain English: what each pull request will contain, what was **held back** and
   why, and the notes. Lead with anything that loses work or needs a hand port. Give the plan id.
3. Stop and wait. Apply only when he says yes to **this** plan in this conversation. A yes to an earlier
   plan, or a general "go ahead and fix things", is not a yes to a new plan.
4. `forge_apply` with `{ id, confirm: true }`. It can take many minutes (installs and checks per repo).
5. Report the outcome per repo: the pull request link, or why it stopped. Apply stops at the first repo
   whose check fails, and says whether main already failed that check without the change.

Never pass `accept_loss` to `forge_plan_adopt_lock` unless he names the skills and agrees their client
changes will be overwritten. Suggest the backport first.

If apply says a repo's main moved since the plan was made, make the plan again and show it again.

## What Forge will not do

- Merge a pull request, push to `main`, or force-push. He merges in GitHub.
- Port conflicting changes on its own. A **conflict** in a backport means the library changed the same
  lines since; those files are listed under Held back for a hand port.
- Read or print keys.

If he asks for something Forge can't do, say so and offer the nearest plan or a manual route.
