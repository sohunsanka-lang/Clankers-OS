import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ApplyHooks, applyPlan } from "../src/apply.ts";
import { gitOut } from "../src/git.ts";
import { buildIndex } from "../src/indexer.ts";
import { planBackport } from "../src/ops/backport.ts";
import { loadPlan } from "../src/plans.ts";
import { mapFor } from "../src/session.ts";
import { type Fixture, MAIN_MERGED, SLACK_CLIENT, buildFixture, commit } from "./fixture.ts";

let fx: Fixture | undefined;
afterEach(() => fx?.cleanup());

interface Pushed { branch: string; head: string; files: string[]; message: string; main: string; slack: string }

function fakeHooks() {
  const pushed: Pushed[] = [];
  const prs: { title: string; body: string; label?: string; branch: string }[] = [];
  const hooks: ApplyHooks = {
    log: () => {},
    fetch: false,
    push: (wt, branch) => {
      pushed.push({
        branch,
        head: gitOut(wt, ["rev-parse", "HEAD"]),
        files: gitOut(wt, ["show", "--name-only", "--format=", "HEAD"]).split("\n").sort(),
        message: gitOut(wt, ["log", "-1", "--format=%B"]),
        main: gitOut(wt, ["show", "HEAD:skills/report/engine/main.ts"]) + "\n",
        slack: gitOut(wt, ["show", "HEAD:skills/report/engine/lib/slack.ts"]) + "\n",
      });
      return { ok: true, code: 0, out: "", err: "" };
    },
    openPr: (pr) => { prs.push(pr); return `https://github.com/${pr.github}/pull/${prs.length}`; },
  };
  return { hooks, pushed, prs };
}

function setup(libCheck?: string) {
  fx = buildFixture(libCheck ? { libCheck } : {});
  buildIndex(fx.fleet, { fetch: false });
  return planBackport(fx.fleet, mapFor(fx.fleet), "acme", "report");
}

describe("apply", () => {
  test("opens a pull request from a forge branch with exactly the planned change", () => {
    const plan = setup();
    const { hooks, pushed, prs } = fakeHooks();
    const done = applyPlan(fx!.fleet, plan.id, hooks);
    expect(done.applied!.results).toEqual([{ repo: "library", ok: true, outcome: "pull-request", detail: "", url: "https://github.com/test/library/pull/1" }]);
    const p = pushed[0]!;
    expect(p.branch).toStartWith("forge/backport-acme-report-");
    expect(p.files).toEqual(["skills/report/engine/lib/slack.ts", "skills/report/engine/main.ts"]);
    expect(p.main).toBe(MAIN_MERGED);
    expect(p.slack).toBe(SLACK_CLIENT);
    expect(p.message).not.toMatch(/co-authored-by/i);
    expect(gitOut(fx!.paths.lib, ["rev-parse", `${p.head}^`])).toBe(fx!.lib.c2);
    expect(prs[0]).toMatchObject({ label: "needs technical review" });
    expect(prs[0]!.body).toContain("- [x] `bun run check` passed");
    // The checked-out folder and its main are untouched; the worktree is gone.
    expect(gitOut(fx!.paths.lib, ["rev-parse", "main"])).toBe(fx!.lib.local);
    expect(gitOut(fx!.paths.lib, ["status", "--porcelain"])).toBe("");
    expect(existsSync(join(fx!.fleet.stateDir, "worktrees", plan.id, "library"))).toBe(false);
    expect(loadPlan(fx!.fleet, plan.id).applied).toBeDefined();
    expect(() => applyPlan(fx!.fleet, plan.id, hooks)).toThrow("already applied");
  }, 60_000);

  test("refuses when the repo's main moved since the plan was made", () => {
    const plan = setup();
    commit(fx!.paths.lib, { "README.md": "moved\n" }, "move main", true);
    const { hooks, pushed } = fakeHooks();
    expect(() => applyPlan(fx!.fleet, plan.id, hooks)).toThrow("main moved since the plan was made");
    expect(pushed).toEqual([]);
  });

  test("refuses a branch outside forge/", () => {
    const plan = setup();
    const file = join(fx!.fleet.stateDir, "plans", `${plan.id}.json`);
    writeFileSync(file, readFileSync(file, "utf8").replace(/"forge\/backport-[^"]+"/, '"main"'));
    expect(() => applyPlan(fx!.fleet, plan.id, fakeHooks().hooks)).toThrow("Forge only pushes forge/");
  });

  test("a failed check stops before any push and says whose failure it is", () => {
    // Passes on main, fails once the client's fix to line 2 is in.
    const plan = setup(`bun -e "process.exit(require('fs').readFileSync('skills/report/engine/main.ts','utf8').includes('l2 = 22') ? 1 : 0)"`);
    const { hooks, pushed } = fakeHooks();
    const done = applyPlan(fx!.fleet, plan.id, hooks);
    const r = done.applied!.results[0]!;
    expect(r).toMatchObject({ repo: "library", ok: false, outcome: "failed" });
    expect(r.detail).toContain("main passes its check without this change, so this change broke it");
    expect(pushed).toEqual([]);
  }, 60_000);
});
