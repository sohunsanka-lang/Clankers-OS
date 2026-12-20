#!/usr/bin/env bun
// Starts the MCP server over stdio, as Droid does, and calls a few read tools against the real fleet.
// Read-only apart from saving one plan; forge_apply is called without confirm, which must refuse.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { join } from "node:path";

const server = join(import.meta.dir, "..", "src", "mcp.ts");
const client = new Client({ name: "forge-smoke", version: "0" });
await client.connect(new StdioClientTransport({ command: "bun", args: [server], stderr: "ignore" }));

const textOf = (r: Awaited<ReturnType<typeof client.callTool>>) =>
  (r.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");

const tools = (await client.listTools()).tools;
console.log(`${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`);

let failed = 0;
async function call(name: string, args: Record<string, unknown>, expect: (t: string, isError: boolean) => boolean) {
  const r = await client.callTool({ name, arguments: args });
  const t = textOf(r);
  const ok = expect(t, !!r.isError);
  if (!ok) failed++;
  console.log(`\n${ok ? "PASS" : "FAIL"} ${name} ${JSON.stringify(args)}${r.isError ? " (error)" : ""}\n${t.split("\n").slice(0, 8).join("\n")}`);
  return t;
}

await call("forge_status", {}, (t, e) => !e && t.includes("pin their skills with a lock"));
await call("forge_show", { skill: "weekly-exec-report" }, (t, e) => !e && t.includes("Sections"));
await call("forge_client", { name: "CSC" }, (t, e) => !e && t.includes("CSC-TTS-Automations"));
await call("forge_drift", { name: "house-tokens" }, (t, e) => !e && t.includes("different versions"));
await call("forge_where", { skill: "no-such-skill" }, (_t, e) => e);
const plan = await call("forge_plan_backport", { repo: "CSC", skill: "weekly-exec-report", ref: "fix/exec-report-crm-offset-cap" },
  (t, e) => !e && t.includes("Apply it only after they say yes"));
const id = /^Plan (\S+)/m.exec(plan)?.[1];
await call("forge_apply", { id, confirm: false }, (t, e) => !e && t.startsWith("Not applied"));

await client.close();
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
