import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE repos (
  name TEXT PRIMARY KEY, kind TEXT, path TEXT, github TEXT, client TEXT, ref TEXT, sha TEXT, date TEXT,
  present INTEGER, note TEXT, branch TEXT,
  lock_commit TEXT, lock_date TEXT, lock_behind INTEGER, lock_skills INTEGER, lock_setup TEXT,
  kit_commit TEXT, kit_synced TEXT, kit_behind INTEGER, kit_status TEXT, kit_edited INTEGER,
  legacy_render TEXT, check_script TEXT, ci_runs_check INTEGER
);
CREATE TABLE library_skills (slug TEXT PRIMARY KEY, files INTEGER, last_commit TEXT, last_date TEXT, description TEXT);
CREATE TABLE skill_copies (
  repo TEXT, slug TEXT, root TEXT, in_library INTEGER, status TEXT,
  files INTEGER, current INTEGER, behind INTEGER, edited INTEGER, extra INTEGER, missing INTEGER,
  oldest_match TEXT, pinned INTEGER, lock_ok INTEGER,
  PRIMARY KEY (repo, root)
);
CREATE TABLE file_status (repo TEXT, slug TEXT, root TEXT, path TEXT, lib_path TEXT, blob TEXT, status TEXT, lib_commit TEXT, lib_date TEXT);
CREATE TABLE shared_copies (lib TEXT, repo TEXT, path TEXT, blob TEXT, status TEXT, canon_date TEXT);
CREATE TABLE configs (repo TEXT, client TEXT, path TEXT, skill TEXT);
CREATE TABLE routines (repo TEXT, path TEXT, skill TEXT, client TEXT);
CREATE TABLE shops (repo TEXT, client TEXT, display TEXT, shop_id TEXT);
CREATE INDEX fs_repo_slug ON file_status (repo, slug);
CREATE INDEX sc_lib ON shared_copies (lib);
`;

export function storePath(stateDir: string): string {
  return join(stateDir, "map.sqlite");
}

/** Build a new map in a temp file and swap it in, so a failed index never leaves half a map. */
export function freshStore(stateDir: string): { db: Database; commit: () => void } {
  mkdirSync(stateDir, { recursive: true });
  const tmp = join(stateDir, `map.${process.pid}.tmp.sqlite`);
  rmSync(tmp, { force: true });
  const db = new Database(tmp);
  db.exec(SCHEMA);
  return {
    db,
    commit: () => { db.close(); renameSync(tmp, storePath(stateDir)); },
  };
}

export function openStore(stateDir: string): Database | null {
  const p = storePath(stateDir);
  return existsSync(p) ? new Database(p, { readonly: true }) : null;
}

export function meta(db: Database, key: string): string | undefined {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
  return row?.value;
}
