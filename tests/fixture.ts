import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Fleet, fromRaw } from "../src/fleet.ts";
import { gitOut } from "../src/git.ts";
import { resetCaches } from "../src/indexer.ts";

type Files = Record<string, string | null>;

/** A repo with one commit per entry; origin/main points at the last one (no network remote needed). */
export function makeRepo(dir: string, commits: Files[]): string[] {
  mkdirSync(dir, { recursive: true });
  gitOut(dir, ["init", "-q", "-b", "main"]);
  const shas = commits.map((c, i) => commit(dir, c, `commit ${i + 1}`));
  gitOut(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return shas;
}

/** A commit on the local main only; origin/main does not move unless push is set. */
export function commit(dir: string, files: Files, msg = "change", push = false): string {
  for (const [p, body] of Object.entries(files)) {
    const f = join(dir, p);
    if (body === null) rmSync(f, { force: true });
    else { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, body); }
  }
  gitOut(dir, ["add", "-A"]);
  gitOut(dir, ["commit", "-q", "--allow-empty", "-m", msg]);
  const sha = gitOut(dir, ["rev-parse", "HEAD"]);
  if (push) gitOut(dir, ["update-ref", "refs/remotes/origin/main", sha]);
  return sha;
}

const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i + 1)).join("\n") + "\n";

export const SKILL_V1 = "---\nname: report\ndescription: Builds the weekly report.\n---\n# Report (/report)\n## Steps\nRun it.\n";
export const SKILL_V2 = SKILL_V1 + "## Posture\nRead-only.\n";
export const MAIN_V1 = lines(10, (i) => `export const l${i} = ${i};`);
export const MAIN_V2 = MAIN_V1.replace("l10 = 10;", "l10 = 100;");
/** The client's fix: line 2, far from the library's own change on line 10, so it merges cleanly. */
export const MAIN_CLIENT = MAIN_V1.replace("l2 = 2;", "l2 = 22;");
export const MAIN_MERGED = MAIN_V2.replace("l2 = 2;", "l2 = 22;");
export const CONF_V1 = lines(6, (i) => `export const c${i} = ${i};`);
export const CONF_V2 = CONF_V1.replace("c5 = 5;", "c5 = 50;");
export const SLACK = "export const slack = 1;\n";
/** A helper the library and the client each added on their own, at different ends of the file. */
const UTIL_V1 = lines(4, (i) => `export const u${i} = ${i};`);
const HELPER = "export function helper(x: number): number {\n  const doubled = x * 2;\n  return doubled + 1;\n}\n";
const TEST_V1 = 'import { l1 } from "../main.ts";\ntest(l1);\n';
export const SLACK_CLIENT = "export const slack = 2;\n";
const TOKENS_V1 = '{ "ink": "#000000" }\n';
const TOKENS_V2 = '{ "ink": "#111111" }\n';

export interface Fixture {
  dir: string;
  fleet: Fleet;
  paths: { lib: string; kit: string; tpl: string; client: string };
  lib: { c1: string; c2: string; local: string };
  kit: { c1: string; c2: string };
  cleanup: () => void;
}

/**
 * A small fleet:
 *   library  two commits on origin/main (v2 changes main.ts line 10, conf.ts line 5, adds a Posture section),
 *            then one local commit that was never pushed and must be ignored.
 *   kit      two versions of the house tokens.
 *   template pins the library's first commit with an untouched copy, and carries kit v1.
 *   client   no lock; its copy of the report skill has a clean fix (main.ts, slack.ts), a client setting
 *            (SKILL.md names the shop), a conflict (conf.ts), a helper the library also added on its own
 *            (util.ts), a test change (tests/main.test.ts), a new file, a config and a skill of its own.
 */
export function buildFixture(o: { libCheck?: string } = {}): Fixture {
  resetCaches();
  const dir = mkdtempSync(join(tmpdir(), "forge-test-"));
  const p = { lib: join(dir, "library"), kit: join(dir, "kit"), tpl: join(dir, "template"), client: join(dir, "acme") };
  const libPkg = JSON.stringify({ name: "library", private: true, scripts: { check: o.libCheck ?? "true" } }, null, 2) + "\n";
  const [l1, l2] = makeRepo(p.lib, [
    {
      "package.json": libPkg,
      "skills/report/SKILL.md": SKILL_V1,
      "skills/report/engine/main.ts": MAIN_V1,
      "skills/report/engine/conf.ts": CONF_V1,
      "skills/report/engine/lib/slack.ts": SLACK,
      "skills/report/engine/util.ts": UTIL_V1,
      "skills/report/engine/tests/main.test.ts": TEST_V1,
      "skills/_template/engine/lib/slack.ts": SLACK,
    },
    {
      "skills/report/SKILL.md": SKILL_V2, "skills/report/engine/main.ts": MAIN_V2, "skills/report/engine/conf.ts": CONF_V2,
      "skills/report/engine/util.ts": UTIL_V1 + HELPER,
    },
  ]) as [string, string];
  const local = commit(p.lib, { "skills/report/SKILL.md": "# local only, never pushed\n" }, "local");
  const [k1, k2] = makeRepo(p.kit, [{ "kit/house-skin/tokens.json": TOKENS_V1 }, { "kit/house-skin/tokens.json": TOKENS_V2 }]) as [string, string];
  makeRepo(p.tpl, [{
    "package.json": JSON.stringify({ name: "template", private: true, scripts: { check: "true" } }) + "\n",
    "skills.lock.json": JSON.stringify({ commit: l1, skills: { report: {} } }) + "\n",
    "scripts/sync-skills.ts": "// the sync script\n",
    "skills/report/SKILL.md": SKILL_V1,
    "skills/report/engine/main.ts": MAIN_V1,
    "skills/report/engine/conf.ts": CONF_V1,
    "skills/report/engine/lib/slack.ts": SLACK,
    "skills/report/engine/util.ts": UTIL_V1,
    "skills/report/engine/tests/main.test.ts": TEST_V1,
    "lib/report-kit/MANIFEST.json": JSON.stringify({ commit: k1, synced: "2026-01-01", files: {} }) + "\n",
    "lib/report-kit/kit/house-skin/tokens.json": TOKENS_V1,
    ".github/workflows/ci.yml": "jobs:\n  check:\n    steps:\n      - run: bun run check\n",
  }]);
  makeRepo(p.client, [{
    "package.json": JSON.stringify({ name: "acme", private: true, scripts: { check: "true" } }) + "\n",
    "skills/report/SKILL.md": SKILL_V1 + "Shop: Acme\n",
    "skills/report/engine/main.ts": MAIN_CLIENT,
    "skills/report/engine/conf.ts": CONF_V1.replace("c5 = 5;", "c5 = 55;"),
    "skills/report/engine/lib/slack.ts": SLACK_CLIENT,
    "skills/report/engine/extra.ts": "export const extra = true;\n",
    "skills/report/engine/util.ts": HELPER + UTIL_V1,
    "skills/report/engine/tests/main.test.ts": TEST_V1 + "test(l2);\n",
    "skills/own/SKILL.md": "---\nname: own\ndescription: Only Acme has this.\n---\n# Own\n",
    "configs/report.json": '{ "shop": "acme" }\n',
    ".github/workflows/ci.yml": "jobs:\n  test:\n    steps:\n      - run: bun test\n",
  }]);
  const fleet = fromRaw({
    root: dir,
    stateDir: join(dir, ".forge"),
    repos: [
      { name: "library", kind: "library", path: p.lib, github: "test/library" },
      { name: "kit", kind: "kit", path: p.kit, github: "test/kit" },
      { name: "template", kind: "template", path: p.tpl, github: "test/template" },
      { name: "acme-repo", kind: "client", path: p.client, github: "test/acme", client: "acme", markers: ["Acme"] },
    ],
    sharedLibs: [
      { name: "slack", match: "(^|/)lib/slack\\.ts$", canon: { repo: "library", path: "skills/_template/engine/lib/slack.ts" } },
      { name: "house-tokens", match: "(^|/)kit/house-skin/tokens\\.json$", canon: { repo: "kit", path: "kit/house-skin/tokens.json" } },
    ],
  }, join(dir, "fleet.json"));
  return { dir, fleet, paths: p, lib: { c1: l1, c2: l2, local }, kit: { c1: k1, c2: k2 }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
