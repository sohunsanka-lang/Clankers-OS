import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export type RepoKind = "library" | "kit" | "template" | "client";

export interface RepoEntry {
  name: string;
  kind: RepoKind;
  path: string;
  github?: string;
  /** The ref to read. Defaults to origin/main. */
  ref?: string;
  client?: string;
  markers?: string[];
  note?: string;
}

export interface SharedLibDef {
  name: string;
  /** Regular expression matched against a repo-relative path. */
  match: string;
  canon?: { repo: string; path: string };
  /** Regex for an import line's module path that pulls this file in (impact). */
  importStem?: string;
  note?: string;
}

export interface Fleet {
  root: string;
  repos: RepoEntry[];
  sharedLibs: SharedLibDef[];
  stateDir: string;
}

export const OS_ROOT = resolve(import.meta.dir, "..");

export function loadFleet(file = process.env.CLANKERS_FLEET ?? join(OS_ROOT, "fleet.json")): Fleet {
  const raw = JSON.parse(readFileSync(file, "utf8")) as {
    root: string; repos: RepoEntry[]; sharedLibs?: SharedLibDef[]; stateDir?: string;
  };
  return fromRaw(raw, file);
}

export function fromRaw(
  raw: { root: string; repos: RepoEntry[]; sharedLibs?: SharedLibDef[]; stateDir?: string },
  file = join(OS_ROOT, "fleet.json"),
): Fleet {
  const base = resolve(file, "..");
  const root = isAbsolute(raw.root) ? raw.root : resolve(base, raw.root);
  const repos = raw.repos.map((r) => ({ ...r, path: isAbsolute(r.path) ? r.path : join(root, r.path) }));
  for (const kind of ["library", "kit"] as const) {
    if (repos.filter((r) => r.kind === kind).length !== 1) throw new Error(`fleet needs exactly one ${kind} repo`);
  }
  const stateDir = raw.stateDir ? resolve(base, raw.stateDir) : join(OS_ROOT, ".forge");
  return { root, repos, sharedLibs: raw.sharedLibs ?? [], stateDir };
}

export const libraryOf = (f: Fleet) => f.repos.find((r) => r.kind === "library")!;
export const kitOf = (f: Fleet) => f.repos.find((r) => r.kind === "kit")!;
export const derivedRepos = (f: Fleet) => f.repos.filter((r) => r.kind === "template" || r.kind === "client");

/** Find a repo by exact name, client slug, or a unique case-insensitive substring of its name. */
export function findRepo(f: Fleet, query: string): RepoEntry {
  const q = query.toLowerCase();
  const exact = f.repos.find((r) => r.name.toLowerCase() === q || r.client?.toLowerCase() === q);
  if (exact) return exact;
  const hits = f.repos.filter((r) => r.name.toLowerCase().includes(q));
  if (hits.length === 1) return hits[0]!;
  if (!hits.length) throw new Error(`no repo in the fleet matches "${query}"`);
  throw new Error(`"${query}" matches ${hits.length} repos: ${hits.map((h) => h.name).join(", ")}`);
}

export function sharedLibFor(f: Fleet, path: string): SharedLibDef | undefined {
  if (path.includes("node_modules/")) return undefined;
  return f.sharedLibs.find((d) => new RegExp(d.match).test(path));
}
