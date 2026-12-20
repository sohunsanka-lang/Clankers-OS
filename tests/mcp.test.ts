import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ApplyHooks } from "../src/apply.ts";
import { buildIndex } from "../src/indexer.ts";
import { createServer } from "../src/mcp.ts";
import { loadPlan } from "../src/plans.ts";
import { type Fixture, buildFixture } from "./fixture.ts";

let fx: Fixture;
let client: Client;
const hooks: ApplyHooks = {
  log: () => {}, fetch: false,
  push: () => { throw new Error("no push in this test"); },
  openPr: () => { throw new Error("no pull request in this test"); },
};

beforeAll(async () => {
  fx = buildFixture();
  buildIndex(fx.fleet, { fetch: false });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer({ fleet: () => fx.fleet, hooks }).connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
});
afterAll(async () => { await client.close(); fx.cleanup(); });

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { text: (r.content as { text: string }[]).map((c) => c.text).join("\n"), isError: !!r.isError };
};

describe("MCP server", () => {
  test("lists the read, plan and apply tools", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("forge_status");
    expect(names).toContain("forge_plan_backport");
    expect(names).toContain("forge_apply");
  });

  test("read tools answer from the map; a bad name is an error, not a crash", async () => {
    expect((await call("forge_status")).text).toContain("1 of 2 repos pin their skills");
    expect(await call("forge_where", { skill: "nope" })).toEqual({ text: 'no skill "nope" in the library or any repo', isError: true });
  });

  test("a plan says nothing changed; apply without confirm refuses", async () => {
    const plan = await call("forge_plan_backport", { repo: "acme", skill: "report" });
    expect(plan.text).toContain("Apply it only after they say yes");
    const id = /^Plan (\S+)/m.exec(plan.text)![1]!;
    const r = await call("forge_apply", { id, confirm: false });
    expect(r.text).toStartWith("Not applied.");
    expect(loadPlan(fx.fleet, id).applied).toBeUndefined();
  });
});
