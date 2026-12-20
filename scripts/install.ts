#!/usr/bin/env bun
// Installs the clankers-forge skill into Droid's and Claude Code's personal skill folders and registers
// the MCP server with both. Safe to run again: it replaces the skill copy and skips registration that exists.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "bun";

const root = resolve(import.meta.dir, "..");
const src = join(root, ".factory", "skills", "clankers-forge", "SKILL.md");
const server = join(root, "src", "mcp.ts");
const check = process.argv.includes("--check");

const targets = [join(homedir(), ".factory", "skills"), join(homedir(), ".claude", "skills")];
let stale = 0;
for (const t of targets) {
  const dest = join(t, "clankers-forge", "SKILL.md");
  const same = existsSync(dest) && readFileSync(dest, "utf8") === readFileSync(src, "utf8");
  if (check) {
    if (!same) { stale++; console.log(`out of date: ${dest}`); }
    continue;
  }
  mkdirSync(join(t, "clankers-forge"), { recursive: true });
  copyFileSync(src, dest);
  console.log(`skill -> ${dest}`);
}

const sh = (cmd: string[]) => {
  const r = spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return { ok: r.exitCode === 0, out: r.stdout.toString() + r.stderr.toString() };
};
const which = (bin: string) => sh(["which", bin]).ok;

if (which("droid")) {
  const listed = sh(["droid", "mcp", "list"]).out;
  if (/^clankers-forge\s/m.test(listed)) console.log("droid: clankers-forge already registered");
  else if (check) { stale++; console.log("droid: clankers-forge not registered"); }
  else {
    const r = sh(["droid", "mcp", "add", "clankers-forge", "bun", server]);
    console.log(`droid: ${r.ok ? "registered clankers-forge" : `failed: ${r.out.trim()}`}`);
  }
}
if (which("claude")) {
  const got = sh(["claude", "mcp", "get", "clankers-forge"]);
  if (got.ok) console.log("claude: clankers-forge already registered");
  else if (check) { stale++; console.log("claude: clankers-forge not registered"); }
  else {
    const r = sh(["claude", "mcp", "add", "--scope", "user", "clankers-forge", "--", "bun", server]);
    console.log(`claude: ${r.ok ? "registered clankers-forge" : `failed: ${r.out.trim()}`}`);
  }
}
if (check) {
  console.log(stale ? `${stale} thing(s) to install: bun run install-forge` : "installed and up to date");
  process.exit(stale ? 1 : 0);
}
