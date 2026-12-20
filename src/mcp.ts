#!/usr/bin/env bun
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { type ApplyHooks, applyPlan, ghHooks } from "./apply.ts";
import { type Fleet, loadFleet } from "./fleet.ts";
import { planAdoptLock } from "./ops/adopt-lock.ts";
import { planBackport } from "./ops/backport.ts";
import { planOnboard } from "./ops/onboard.ts";
import { planRollout } from "./ops/rollout.ts";
import { listPlans, loadPlan, renderPlan } from "./plans.ts";
import { client, drift, impact, show, status, where } from "./queries.ts";
import { describeIndex, mapFor, reindex } from "./session.ts";

type Reply = { content: { type: "text"; text: string }[]; isError?: boolean };
const reply = (text: string, isError = false): Reply => ({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });

const PLAN_FOOTER =
  "\n\nNothing has changed. Show this plan to the user. Apply it only after they say yes, with forge_apply { id, confirm: true }.";

export interface ServerOptions {
  fleet?: () => Fleet;
  hooks?: ApplyHooks;
}

export function createServer(o: ServerOptions = {}): McpServer {
  const getFleet = o.fleet ?? (() => loadFleet());
  // stdout carries the MCP protocol, so apply progress must go to stderr.
  const hooks = o.hooks ?? { ...ghHooks, log: (m: string) => console.error(m) };
  const server = new McpServer({ name: "clankers-forge", version: "0.1.0" });

  /** Runs a query against a fresh handle on the map, so a re-index between calls is always seen. */
  const withMap = (fn: (f: Fleet, db: ReturnType<typeof mapFor>) => string) => async (): Promise<Reply> => {
    try {
      const f = getFleet();
      const db = mapFor(f);
      try { return reply(fn(f, db)); } finally { db.close(); }
    } catch (e) {
      return reply((e as Error).message, true);
    }
  };
  const read = { readOnlyHint: true, openWorldHint: false } as const;
  const planning = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

  server.registerTool("forge_index", {
    title: "Refresh the fleet map",
    description: "Fetch every repo in the Clankers fleet and rebuild the map from each repo's origin/main. Run it before answering if the map may be stale (status shows when it was built). Takes about 15 seconds.",
    inputSchema: { fetch: z.boolean().optional().describe("Fetch from GitHub first (default true). false rebuilds from the last fetch.") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ fetch }) => {
    try {
      const doFetch = fetch ?? true;
      return reply(describeIndex(reindex(getFleet(), doFetch, (m) => console.error(m)), doFetch));
    } catch (e) { return reply((e as Error).message, true); }
  });

  server.registerTool("forge_status", {
    title: "Fleet status",
    description: "Every client and template repo: whether it pins its skills with a lock, how many library skills are current, behind or edited by hand, its own skills, its report kit version, old render code, and shared files that differ from the master copy.",
    annotations: read,
  }, withMap((_f, db) => status(db)));

  server.registerTool("forge_drift", {
    title: "Versions of a skill or shared file",
    description: "Every version of one skill (e.g. weekly-exec-report) or one shared file (paging, slack, run-record, cruva-client, house-tokens, legacy-house-tokens) and which repos have which version.",
    inputSchema: { name: z.string().describe("A skill slug or a shared file name") },
    annotations: read,
  }, async ({ name }) => withMap((f, db) => drift(db, f, name))());

  server.registerTool("forge_where", {
    title: "Where a skill runs",
    description: "The repos running a skill, the state of each copy, whether it is pinned, and the client configs and routines for it.",
    inputSchema: { skill: z.string() },
    annotations: read,
  }, async ({ skill }) => withMap((_f, db) => where(db, skill))());

  server.registerTool("forge_impact", {
    title: "What a change would reach",
    description: "What changing something would reach: a shared file (e.g. house-tokens: which repos and skills copy or import it), a skill (every repo running it), or any other text (a plain search of every repo's main).",
    inputSchema: { target: z.string() },
    annotations: read,
  }, async ({ target }) => withMap((f, db) => impact(db, f, target))());

  server.registerTool("forge_client", {
    title: "One client on one page",
    description: "Everything about one client repo: lock, kit, CI, shops on the roster, every skill with its state, configs, routines and shared files off master. Accepts the repo name or the client slug (e.g. CSC).",
    inputSchema: { name: z.string() },
    annotations: read,
  }, async ({ name }) => withMap((f, db) => client(db, f, name))());

  server.registerTool("forge_show", {
    title: "Read part of a skill",
    description: "Read a skill's SKILL.md from the library (or from one client's copy), one section at a time. Without section it returns the outline. With config it returns the client's config files for the skill.",
    inputSchema: {
      skill: z.string(),
      section: z.string().optional().describe("Heading text to return just that section"),
      client: z.string().optional().describe("Read this client's copy instead of the library's"),
      file: z.string().optional().describe("Another file in the skill folder, e.g. engine/config.ts"),
      full: z.boolean().optional().describe("Return the whole file instead of the outline"),
      config: z.boolean().optional().describe("Return the client's config files for this skill (needs client)"),
    },
    annotations: read,
  }, async (a) => withMap((f, db) => show(db, f, a.skill, {
    ...(a.section ? { section: a.section } : {}),
    ...(a.client ? { client: a.client } : {}),
    ...(a.file ? { file: a.file } : {}),
    full: !!a.full, config: !!a.config,
  }))());

  server.registerTool("forge_plan_backport", {
    title: "Plan: bring a client's fixes back to the library",
    description: "Compare a client's copy of a skill with the library and sort every file: same, behind, real fix (goes to the library), client setting (belongs in the client's config), mixed, conflict (port by hand), new file. Saves a plan for a library pull request with the clean fixes. Changes nothing.",
    inputSchema: {
      repo: z.string().describe("Client repo or client slug, e.g. CSC"),
      skill: z.string(),
      ref: z.string().optional().describe("Read the client's copy from this branch instead of main, e.g. fix/exec-report-crm-offset-cap"),
      include: z.array(z.string()).optional().describe("New files (paths inside the skill) to add to the library too"),
    },
    annotations: planning,
  }, async (a) => withMap((f, db) => renderPlan(planBackport(f, db, a.repo, a.skill, {
    ...(a.ref ? { ref: a.ref } : {}), include: a.include ?? [],
  })) + PLAN_FOOTER)());

  server.registerTool("forge_plan_adopt_lock", {
    title: "Plan: move a client onto skills.lock.json",
    description: "Plan moving a hand-copied client repo onto the skills lock. A skill is pinned only when syncing it loses nothing the client has; the rest are held back with the backport to run first. Also adds the sync script and wires bun run check into CI. Changes nothing.",
    inputSchema: {
      repo: z.string(),
      accept_loss: z.array(z.string()).optional().describe("Skills to pin anyway, overwriting the client's changes. Only with the user's explicit say-so."),
    },
    annotations: planning,
  }, async (a) => withMap((f, db) => renderPlan(planAdoptLock(f, db, a.repo, { acceptLoss: a.accept_loss ?? [] })) + PLAN_FOOTER)());

  server.registerTool("forge_plan_rollout", {
    title: "Plan: roll the library, the kit or one skill out to clients",
    description: "Plan one pull request per repo that bumps it to the library's main (target library or a skill slug) or the report kit's main (target kit), each running the repo's bun run check. Only repos that pin with a lock are included for library rollouts. Changes nothing.",
    inputSchema: {
      target: z.string().describe("library, kit, or a skill slug"),
      clients: z.array(z.string()).optional().describe("Only these repos or client slugs"),
    },
    annotations: planning,
  }, async (a) => withMap((f, db) => renderPlan(planRollout(f, db, a.target, { clients: a.clients ?? [] })) + PLAN_FOOTER)());

  server.registerTool("forge_plan_onboard", {
    title: "Plan: onboard a new client shop",
    description: "Plan running a repo's own onboard or scaffold-client script with the given arguments on a branch, then its check, then a pull request. Changes nothing.",
    inputSchema: { repo: z.string(), args: z.array(z.string()).describe("Arguments for the repo's onboard script") },
    annotations: planning,
  }, async (a) => withMap((f, db) => renderPlan(planOnboard(f, db, a.repo, a.args)) + PLAN_FOOTER)());

  server.registerTool("forge_plans", {
    title: "Saved plans",
    description: "Every saved plan, newest first, with whether it was applied.",
    annotations: read,
  }, async () => {
    try {
      const ps = listPlans(getFleet());
      return reply(ps.length ? ps.map((p) => `${p.id}  ${p.applied ? "applied" : p.actions.length ? "ready" : "nothing to apply"}  ${p.title}`).join("\n") : "no saved plans");
    } catch (e) { return reply((e as Error).message, true); }
  });

  server.registerTool("forge_plan_show", {
    title: "Show one saved plan",
    description: "Show a saved plan, and its results if it was applied.",
    inputSchema: { id: z.string() },
    annotations: read,
  }, async ({ id }) => {
    try { return reply(renderPlan(loadPlan(getFleet(), id))); } catch (e) { return reply((e as Error).message, true); }
  });

  server.registerTool("forge_apply", {
    title: "Apply a saved plan (opens pull requests)",
    description: "Run a saved plan exactly as shown: a fresh worktree and forge/ branch per repo, the plan's steps, bun run check, commit, push the branch and open a pull request. Never merges and never pushes main. Refuses if any repo's main moved since the plan was made. Only call with confirm: true after the user has seen the plan and said yes in this conversation. Can take many minutes.",
    inputSchema: {
      id: z.string(),
      confirm: z.boolean().describe("true only after the user approved this exact plan"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ id, confirm }) => {
    try {
      const f = getFleet();
      const plan = loadPlan(f, id);
      if (confirm !== true) {
        return reply(`Not applied. Show the user this plan and ask them to approve it, then call forge_apply with confirm: true.\n\n${renderPlan(plan)}`);
      }
      const done = applyPlan(f, id, hooks);
      return reply(renderPlan(done), !done.applied!.results.every((r) => r.ok));
    } catch (e) { return reply((e as Error).message, true); }
  });

  return server;
}

if (import.meta.main) {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error("clankers-forge MCP server ready (stdio)");
}
