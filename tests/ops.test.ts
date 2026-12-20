import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { buildIndex } from "../src/indexer.ts";
import { analyzeCopy } from "../src/ops/analyze.ts";
import { planAdoptLock } from "../src/ops/adopt-lock.ts";
import { planBackport } from "../src/ops/backport.ts";
import { planRollout } from "../src/ops/rollout.ts";
import { listPlans, loadPlan, renderPlan } from "../src/plans.ts";
import { mapFor } from "../src/session.ts";
import { type Fixture, MAIN_CLIENT, MAIN_MERGED, buildFixture } from "./fixture.ts";

let fx: Fixture;
// Planning changes no repo, so one fleet serves every test here.
beforeAll(() => { fx = buildFixture(); buildIndex(fx.fleet, { fetch: false }); });
afterAll(() => fx.cleanup());

const acme = () => fx.fleet.repos.find((r) => r.name === "acme-repo")!;

describe("backport sorting", () => {
  test("every file of the client copy gets the right verdict", () => {
    const db = mapFor(fx.fleet);
    const a = analyzeCopy(fx.fleet, db, acme(), "report");
    const v = Object.fromEntries(a.files.map((f) => [f.libPath.replace("skills/report/", ""), f.verdict]));
    expect(v).toEqual({
      "SKILL.md": "setting",
      "engine/conf.ts": "conflict",
      "engine/extra.ts": "new-file",
      "engine/lib/slack.ts": "fix",
      "engine/main.ts": "fix",
      "engine/tests/main.test.ts": "fix",
      "engine/util.ts": "conflict",
    });
    expect(a.files.find((f) => f.path.endsWith("util.ts"))!.detail).toContain("the library already has 3 of the 3 lines this adds");
    const main = a.files.find((f) => f.path.endsWith("main.ts"))!;
    expect(main.merged!.toString()).toBe(MAIN_MERGED);
    expect(main.client!.toString()).toBe(MAIN_CLIENT);
    expect(a.files.find((f) => f.path.endsWith("SKILL.md"))!.markerLines).toEqual(["Shop: Acme"]);
  });

  test("the plan carries the clean fixes, merged onto the library, and holds back the rest", () => {
    const p = planBackport(fx.fleet, mapFor(fx.fleet), "acme", "report");
    expect(p.repos).toEqual({ library: fx.lib.c2 });
    const a = p.actions[0]!;
    expect(a).toMatchObject({ repo: "library", base: fx.lib.c2, label: "needs technical review" });
    expect(a.branch).toStartWith("forge/backport-acme-report-");
    const writes = a.steps.filter((s) => s.type === "write") as { path: string; base64: string }[];
    expect(writes.map((s) => s.path).sort()).toEqual(["skills/report/engine/lib/slack.ts", "skills/report/engine/main.ts"]);
    expect(Buffer.from(writes.find((w) => w.path.endsWith("main.ts"))!.base64, "base64").toString()).toBe(MAIN_MERGED);
    expect(a.steps.map((s) => s.type).slice(-2)).toEqual(["install-all", "check"]);
    expect(p.heldBack.join("\n")).toMatch(/SKILL\.md: client-specific[\s\S]*conf\.ts: .*port it by hand[\s\S]*extra\.ts: a file the library never had/);
    for (const h of ["## What changed", "## What could break", "## Which clients it touches", "## Checks"]) expect(a.body).toContain(h);
    expect(a.body).toContain(p.id);
    expect(renderPlan(p)).toContain(`To run it: apply ${p.id}`);
  });

  test("a change the library already made on its own is held back, not merged twice", () => {
    const p = planBackport(fx.fleet, mapFor(fx.fleet), "acme", "report");
    expect(p.actions[0]!.steps.some((s) => s.type === "write" && s.path.endsWith("util.ts"))).toBe(false);
    expect(p.heldBack.find((h) => h.startsWith("engine/util.ts"))).toContain("so a merge would duplicate it; port it by hand");
  });

  test("a test change waits for the code it tests", () => {
    const p = planBackport(fx.fleet, mapFor(fx.fleet), "acme", "report");
    expect(p.actions[0]!.steps.some((s) => s.type === "write" && s.path.endsWith("main.test.ts"))).toBe(false);
    expect(p.heldBack.find((h) => h.startsWith("engine/tests/main.test.ts"))).toContain("a test change, and 3 code file(s) of this copy are held back");
  });

  test("--include adds a new file or a held-back test", () => {
    const p = planBackport(fx.fleet, mapFor(fx.fleet), "acme", "report", { include: ["engine/extra.ts", "engine/tests/main.test.ts"] });
    const written = p.actions[0]!.steps.flatMap((s) => (s.type === "write" ? [s.path] : []));
    expect(written).toContain("skills/report/engine/extra.ts");
    expect(written).toContain("skills/report/engine/tests/main.test.ts");
  });

  test("two plans made at once never overwrite each other", () => {
    const a = planBackport(fx.fleet, mapFor(fx.fleet), "acme", "report");
    const b = planBackport(fx.fleet, mapFor(fx.fleet), "acme", "report");
    expect(a.id).not.toBe(b.id);
    const ids = listPlans(fx.fleet).map((p) => p.id);
    expect(ids).toContain(a.id);
    expect(ids).toContain(b.id);
    expect(loadPlan(fx.fleet, a.id).id).toBe(a.id);
  });
});

describe("adopt-lock", () => {
  test("a skill that would lose client work is held back, and nothing is planned", () => {
    const p = planAdoptLock(fx.fleet, mapFor(fx.fleet), "acme");
    expect(p.actions).toEqual([]);
    expect(p.heldBack[0]).toContain("report: syncing would overwrite");
    expect(p.summary).toContain("backport first");
  });

  test("with the loss accepted, it adds the sync script, the lock check and a CI check", () => {
    const p = planAdoptLock(fx.fleet, mapFor(fx.fleet), "acme", { acceptLoss: ["report"] });
    const steps = p.actions[0]!.steps;
    expect(steps.map((s) => s.type)).toEqual(["copy", "scripts", "run", "write", "install-all", "check"]);
    expect(steps[0]).toMatchObject({ fromRepo: "template", paths: ["scripts/sync-skills.ts"] });
    expect(steps[2]).toMatchObject({ cmd: ["bun", "scripts/sync-skills.ts", "--commit", fx.lib.c2, "--from", fx.paths.lib, "report"] });
    expect(steps[3]).toMatchObject({ path: ".github/workflows/forge-check.yml" });
  });

  test("a repo that already pins is sent to rollout", () => {
    expect(() => planAdoptLock(fx.fleet, mapFor(fx.fleet), "template")).toThrow("use plan rollout");
  });
});

describe("rollout", () => {
  test("library: only repos with a lock, bumped to the library's main", () => {
    const p = planRollout(fx.fleet, mapFor(fx.fleet), "library");
    expect(p.actions.map((a) => a.repo)).toEqual(["template"]);
    expect(p.actions[0]!.title).toBe(`Bump library to ${fx.lib.c2.slice(0, 7)}`);
    expect(p.actions[0]!.steps[0]).toMatchObject({ type: "run", cmd: ["bun", "scripts/sync-skills.ts", "--commit", fx.lib.c2, "--from", fx.paths.lib] });
  });

  test("kit: only repos that vendor the kit", () => {
    const p = planRollout(fx.fleet, mapFor(fx.fleet), "kit");
    expect(p.actions.map((a) => a.repo)).toEqual(["template"]);
    expect(p.actions[0]!.steps[0]).toMatchObject({ type: "kit-sync", kitSha: fx.kit.c2 });
  });

  test("--clients narrows it", () => {
    expect(planRollout(fx.fleet, mapFor(fx.fleet), "library", { clients: ["acme"] }).actions).toEqual([]);
  });
});
