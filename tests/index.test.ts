import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { buildHist, buildIndex, classifyBlob } from "../src/indexer.ts";
import { drift, impact, show, status, where } from "../src/queries.ts";
import { openStore } from "../src/store.ts";
import { type Fixture, buildFixture } from "./fixture.ts";

describe("classifyBlob", () => {
  const v = (path: string, blob: string, commit: string) => ({ path, blob, commit, date: "2026-01-0" + commit });
  const h = buildHist([v("a", "x1", "1"), v("a", "x2", "2")], [{ mode: "100644", type: "blob", blob: "x2", path: "a" }]);
  test("current, behind, edited, extra", () => {
    expect(classifyBlob(h, "a", "x2").status).toBe("current");
    expect(classifyBlob(h, "a", "x1")).toMatchObject({ status: "behind", v: { commit: "1" } });
    expect(classifyBlob(h, "a", "zz").status).toBe("edited");
    expect(classifyBlob(h, "b", "x1").status).toBe("extra");
  });
});

describe("index of a small fleet", () => {
  let fx: Fixture;
  let db: Database;
  beforeAll(() => {
    fx = buildFixture();
    buildIndex(fx.fleet, { fetch: false });
    db = openStore(fx.fleet.stateDir)!;
  });
  afterAll(() => { db.close(); fx.cleanup(); });

  const copy = (repo: string, slug: string) => db.query("SELECT * FROM skill_copies WHERE repo = ? AND slug = ?").get(repo, slug) as Record<string, unknown>;
  const fileStatus = (repo: string, path: string) => (db.query("SELECT status FROM file_status WHERE repo = ? AND path = ?").get(repo, path) as { status: string }).status;

  test("reads origin/main, not a local commit that was never pushed", () => {
    expect((db.query("SELECT value FROM meta WHERE key = 'library_sha'").get() as { value: string }).value).toBe(fx.lib.c2);
    expect(show(db, fx.fleet, "report", { section: "Posture" })).toContain("Read-only.");
    expect(show(db, fx.fleet, "report", { full: true })).not.toContain("local only");
  });

  test("an untouched copy of an older library version is behind, pinned and at its pin", () => {
    expect(copy("template", "report")).toMatchObject({ status: "behind", in_library: 1, pinned: 1, lock_ok: 1, behind: 3, edited: 0 });
    const r = db.query("SELECT lock_commit, lock_behind, kit_status, kit_behind, ci_runs_check FROM repos WHERE name = 'template'").get();
    expect(r).toMatchObject({ lock_commit: fx.lib.c1, lock_behind: 1, kit_status: "behind", kit_behind: 1, ci_runs_check: 1 });
  });

  test("a hand-edited copy is edited, file by file", () => {
    expect(copy("acme-repo", "report")).toMatchObject({ status: "edited", pinned: 0, extra: 1 });
    expect(fileStatus("acme-repo", "skills/report/engine/main.ts")).toBe("edited");
    expect(fileStatus("acme-repo", "skills/report/engine/extra.ts")).toBe("extra");
    expect(copy("acme-repo", "own")).toMatchObject({ status: "own", in_library: 0 });
    expect(db.query("SELECT ci_runs_check, lock_commit FROM repos WHERE name = 'acme-repo'").get()).toEqual({ ci_runs_check: 0, lock_commit: null });
    expect(db.query("SELECT skill FROM configs WHERE repo = 'acme-repo'").all()).toEqual([{ skill: "report" }]);
  });

  test("shared files are matched to their master", () => {
    const s = (repo: string, lib: string) => (db.query("SELECT status FROM shared_copies WHERE repo = ? AND lib = ? ORDER BY path").all(repo, lib) as { status: string }[]).map((x) => x.status);
    expect(s("library", "slack")).toEqual(["canon", "canon"]);
    expect(s("acme-repo", "slack")).toEqual(["other"]);
    expect(s("template", "house-tokens")).toEqual(["older canon"]);
  });

  test("status, drift, where and impact read the map", () => {
    const st = status(db);
    expect(st).toContain("1 of 2 repos pin their skills with a lock. 1 carry library skills edited by hand.");
    expect(drift(db, fx.fleet, "slack")).toContain("4 copies in 3 repos, 2 different versions.");
    const d = drift(db, fx.fleet, "report");
    expect(d).toContain("template");
    expect(d).toContain("engine/conf.ts, engine/lib/slack.ts +1 more");
    expect(where(db, "report")).toMatch(/acme-repo\s+edited\s+no\s+1/);
    expect(impact(db, fx.fleet, "slack")).toContain("reaches 3 repos");
    expect(() => where(db, "nope")).toThrow("no skill");
  });
});
