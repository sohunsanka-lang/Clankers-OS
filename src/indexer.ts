import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { type Fleet, type RepoEntry, derivedRepos, kitOf, libraryOf, sharedLibFor } from "./fleet.ts";
import {
  type TreeEntry, type Version, catBlobs, currentBranch, fetchRepo, hasRemote, history, lsTree, resolveRef, revCount,
} from "./git.ts";
import { freshStore } from "./store.ts";

export interface IndexOptions { fetch?: boolean; log?: (m: string) => void }
export interface IndexReport { repos: number; missing: string[]; fetchFailed: string[]; ms: number }

/** Every version a source repo has held, by path and by blob, plus what is on its main now. */
export interface Hist { byPath: Map<string, Version[]>; byBlob: Map<string, Version[]>; head: Map<string, string> }

export function buildHist(versions: Version[], head: TreeEntry[]): Hist {
  const byPath = new Map<string, Version[]>();
  const byBlob = new Map<string, Version[]>();
  for (const v of versions) {
    (byPath.get(v.path) ?? byPath.set(v.path, []).get(v.path)!).push(v);
    (byBlob.get(v.blob) ?? byBlob.set(v.blob, []).get(v.blob)!).push(v);
  }
  return { byPath, byBlob, head: new Map(head.map((e) => [e.path, e.blob])) };
}

export type FileStatus = "current" | "behind" | "edited" | "extra" | "missing";

/**
 * Where a copied file stands against its source: the same as main now (current), the same as an
 * older version on main (behind), a path the source has but content it never had (edited), or a
 * path the source never had (extra).
 */
export function classifyBlob(h: Hist, srcPath: string, blob: string): { status: FileStatus; v?: Version } {
  if (h.head.get(srcPath) === blob) return { status: "current" };
  const versions = h.byPath.get(srcPath);
  const v = versions && [...versions].reverse().find((x) => x.blob === blob);
  if (v) return { status: "behind", v };
  if (h.head.has(srcPath) || versions) return { status: "edited" };
  return { status: "extra" };
}

const SKILL_FILE = /^(skills|\.claude\/skills)\/([^/]+)\/(.+)$/;
const KIT_FILE = /^lib\/report-kit\/((kit|pages|decks)\/.+)$/;
const SKIP = /(^|\/)node_modules\//;

function json<T>(buf: Buffer | undefined): T | null {
  if (!buf) return null;
  try { return JSON.parse(buf.toString("utf8")) as T; } catch { return null; }
}

function frontmatterDescription(md: string): string {
  const m = /^---\n([\s\S]*?)\n---/.exec(md);
  const line = m?.[1]?.split("\n").find((l) => l.startsWith("description:"));
  return line ? line.slice("description:".length).trim().replace(/^["']|["']$/g, "") : "";
}

interface Lock { commit: string; setup?: string[]; skills: Record<string, unknown> }
interface KitManifest { commit: string; synced?: string; files: Record<string, string> }

export function buildIndex(fleet: Fleet, opts: IndexOptions = {}): IndexReport {
  const t0 = Date.now();
  resetCaches();
  const log = opts.log ?? (() => {});
  const report: IndexReport = { repos: 0, missing: [], fetchFailed: [], ms: 0 };

  const present = fleet.repos.filter((r) => {
    const ok = existsSync(r.path);
    if (!ok) report.missing.push(r.name);
    return ok;
  });
  if (opts.fetch) {
    for (const r of present) {
      if (r.ref || !hasRemote(r.path)) continue;
      log(`fetch ${r.name}`);
      if (!fetchRepo(r.path).ok) report.fetchFailed.push(r.name);
    }
  }

  const lib = libraryOf(fleet);
  const kit = kitOf(fleet);
  const libRef = resolveRef(lib.path, lib.ref);
  const kitRef = resolveRef(kit.path, kit.ref);
  const libTree = lsTree(lib.path, libRef.sha);
  const kitTree = lsTree(kit.path, kitRef.sha);
  const libHist = buildHist(history(lib.path, libRef.sha, ["skills"]), libTree.filter((e) => e.path.startsWith("skills/")));
  const kitHist = buildHist(history(kit.path, kitRef.sha, ["kit", "pages", "decks"]), kitTree.filter((e) => /^(kit|pages|decks)\//.test(e.path)));

  const { db, commit } = freshStore(fleet.stateDir);
  try {
    db.transaction(() => {
      const setMeta = db.prepare("INSERT INTO meta VALUES (?, ?)");
      setMeta.run("indexed_at", new Date().toISOString());
      setMeta.run("fetched", opts.fetch ? "yes" : "no");
      setMeta.run("library", lib.name); setMeta.run("library_sha", libRef.sha); setMeta.run("library_date", libRef.date);
      setMeta.run("kit", kit.name); setMeta.run("kit_sha", kitRef.sha); setMeta.run("kit_date", kitRef.date);

      indexLibrarySkills(db, lib, libTree, libHist);

      const trees = new Map<string, { entry: RepoEntry; sha: string; tree: TreeEntry[] }>();
      trees.set(lib.name, { entry: lib, sha: libRef.sha, tree: libTree });
      trees.set(kit.name, { entry: kit, sha: kitRef.sha, tree: kitTree });
      const insRepo = db.prepare(`INSERT INTO repos (name, kind, path, github, client, ref, sha, date, present, note, branch)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const r of fleet.repos) {
        if (!present.includes(r)) {
          insRepo.run(r.name, r.kind, r.path, r.github ?? null, r.client ?? null, r.ref ?? "origin/main", null, null, 0, "folder not found", null);
          continue;
        }
        let res;
        try { res = r === lib ? libRef : r === kit ? kitRef : resolveRef(r.path, r.ref); } catch (e) {
          insRepo.run(r.name, r.kind, r.path, r.github ?? null, r.client ?? null, r.ref ?? "origin/main", null, null, 0, (e as Error).message, null);
          report.missing.push(r.name);
          continue;
        }
        insRepo.run(r.name, r.kind, r.path, r.github ?? null, r.client ?? null, res.ref, res.sha, res.date, 1, r.note ?? null, currentBranch(r.path));
        if (!trees.has(r.name)) trees.set(r.name, { entry: r, sha: res.sha, tree: r === lib || r === kit ? [] : lsTree(r.path, res.sha) });
        report.repos++;
      }

      const lockTrees = new Map<string, Map<string, string> | null>();
      for (const r of derivedRepos(fleet)) {
        const t = trees.get(r.name);
        if (!t) continue;
        log(`index ${r.name}`);
        indexDerived(db, fleet, t.entry, t.tree, libHist, kitHist, lib, libRef.sha, kit, kitRef.sha, lockTrees);
      }
      for (const { entry, tree } of trees.values()) indexShared(db, fleet, entry, tree, trees);
    })();
    commit();
  } catch (e) {
    db.close();
    throw e;
  }
  report.ms = Date.now() - t0;
  return report;
}

function indexLibrarySkills(db: Database, lib: RepoEntry, tree: TreeEntry[], hist: Hist): void {
  const bySlug = new Map<string, TreeEntry[]>();
  for (const e of tree) {
    const m = /^skills\/([^/]+)\/.+/.exec(e.path);
    if (m) (bySlug.get(m[1]!) ?? bySlug.set(m[1]!, []).get(m[1]!)!).push(e);
  }
  const skillMd = [...bySlug.values()].map((es) => es.find((e) => /^skills\/[^/]+\/SKILL\.md$/.test(e.path))?.blob).filter(Boolean) as string[];
  const contents = catBlobs(lib.path, skillMd);
  const ins = db.prepare("INSERT INTO library_skills VALUES (?, ?, ?, ?, ?)");
  for (const [slug, es] of bySlug) {
    let last: Version | undefined;
    for (const e of es) for (const v of hist.byPath.get(e.path) ?? []) if (!last || v.date > last.date) last = v;
    const md = es.find((e) => e.path === `skills/${slug}/SKILL.md`);
    const desc = md ? frontmatterDescription(contents.get(md.blob)?.toString("utf8") ?? "") : "";
    ins.run(slug, es.length, last?.commit ?? null, last?.date ?? null, desc);
  }
}

function indexDerived(
  db: Database, fleet: Fleet, r: RepoEntry, tree: TreeEntry[], libHist: Hist, kitHist: Hist,
  lib: RepoEntry, libSha: string, kit: RepoEntry, kitSha: string, lockTrees: Map<string, Map<string, string> | null>,
): void {
  const byPath = new Map(tree.map((e) => [e.path, e]));
  const meta = catBlobs(r.path, ["skills.lock.json", "lib/report-kit/MANIFEST.json", "package.json", "clients/account-map.json"]
    .map((p) => byPath.get(p)?.blob).filter(Boolean) as string[]);
  const fileOf = (p: string) => { const e = byPath.get(p); return e ? meta.get(e.blob) : undefined; };
  const lock = json<Lock>(fileOf("skills.lock.json"));
  const manifest = json<KitManifest>(fileOf("lib/report-kit/MANIFEST.json"));
  const pkg = json<{ scripts?: Record<string, string> }>(fileOf("package.json"));
  const roster = json<{ clients?: { slug?: string; display_name?: string; cruva_shop_id?: string }[] }>(fileOf("clients/account-map.json"));

  // Lock: the library tree at the pinned commit, for checking each pinned skill is untouched.
  let lockTree: Map<string, string> | null = null;
  if (lock?.commit) {
    if (!lockTrees.has(lock.commit)) {
      try { lockTrees.set(lock.commit, new Map(lsTree(lib.path, lock.commit, ["skills"]).map((e) => [e.path, e.blob]))); }
      catch { lockTrees.set(lock.commit, null); }
    }
    lockTree = lockTrees.get(lock.commit) ?? null;
  }

  // Skill copies.
  const copies = new Map<string, { slug: string; root: string; files: TreeEntry[] }>();
  for (const e of tree) {
    if (e.mode === "120000" || SKIP.test(e.path)) continue;
    const m = SKILL_FILE.exec(e.path);
    if (!m) continue;
    const root = `${m[1]}/${m[2]}`;
    (copies.get(root) ?? copies.set(root, { slug: m[2]!, root, files: [] }).get(root)!).files.push(e);
  }
  const insCopy = db.prepare(`INSERT INTO skill_copies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insFile = db.prepare(`INSERT INTO file_status VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const { slug, root, files } of copies.values()) {
    const libPrefix = `skills/${slug}/`;
    const inLibrary = [...libHist.head.keys()].some((p) => p.startsWith(libPrefix));
    const n = { current: 0, behind: 0, edited: 0, extra: 0, missing: 0 };
    let oldest: string | null = null;
    const seen = new Set<string>();
    for (const f of files) {
      const libPath = libPrefix + f.path.slice(root.length + 1);
      seen.add(libPath);
      const c = inLibrary ? classifyBlob(libHist, libPath, f.blob) : { status: "extra" as FileStatus };
      n[c.status]++;
      if (c.v && (!oldest || c.v.date < oldest)) oldest = c.v.date;
      insFile.run(r.name, slug, root, f.path, libPath, f.blob, c.status, c.v?.commit ?? null, c.v?.date ?? null);
    }
    if (inLibrary) {
      for (const p of libHist.head.keys()) {
        if (p.startsWith(libPrefix) && !seen.has(p)) {
          n.missing++;
          insFile.run(r.name, slug, root, null, p, null, "missing", null, null);
        }
      }
    }
    const status = !inLibrary ? "own" : n.edited ? "edited" : n.behind || n.missing ? "behind" : "current";
    const pinned = !!lock && root === `skills/${slug}` && slug in lock.skills;
    let lockOk: number | null = null;
    if (pinned && lockTree) {
      const want = [...lockTree].filter(([p]) => p.startsWith(libPrefix));
      const have = new Map(files.map((f) => [`skills/${slug}/${f.path.slice(root.length + 1)}`, f.blob]));
      lockOk = want.length === have.size && want.every(([p, b]) => have.get(p) === b) ? 1 : 0;
    }
    insCopy.run(r.name, slug, root, inLibrary ? 1 : 0, status, files.length, n.current, n.behind, n.edited, n.extra, n.missing, oldest, pinned ? 1 : 0, lockOk);
  }

  // Report kit.
  const kitFiles = tree.filter((e) => KIT_FILE.test(e.path));
  let kitStatus: string | null = null, kitEdited = 0, kitBehind: number | null = null;
  if (kitFiles.length) {
    const n = { current: 0, behind: 0, edited: 0, extra: 0 };
    const seen = new Set<string>();
    for (const f of kitFiles) {
      const kp = KIT_FILE.exec(f.path)![1]!;
      seen.add(kp);
      const s = classifyBlob(kitHist, kp, f.blob).status;
      if (s !== "missing") n[s]++;
    }
    const missing = [...kitHist.head.keys()].filter((p) => !seen.has(p)).length;
    kitEdited = n.edited;
    kitStatus = !manifest ? "unmanaged" : n.edited ? "edited" : n.behind || missing ? "behind" : "current";
    if (manifest?.commit) kitBehind = revCount(kit.path, `${manifest.commit}..${kitSha}`);
  }
  const legacy = ["lib/house-skin", "lib/report-chassis"].filter((d) => tree.some((e) => e.path.startsWith(d + "/")));

  // CI: does any workflow run the repo's check?
  const wf = tree.filter((e) => /^\.github\/workflows\/.+\.ya?ml$/.test(e.path));
  const wfText = [...catBlobs(r.path, wf.map((e) => e.blob)).values()].map((b) => b.toString("utf8")).join("\n");

  db.prepare(`UPDATE repos SET lock_commit = ?, lock_date = ?, lock_behind = ?, lock_skills = ?, lock_setup = ?,
      kit_commit = ?, kit_synced = ?, kit_behind = ?, kit_status = ?, kit_edited = ?, legacy_render = ?,
      check_script = ?, ci_runs_check = ? WHERE name = ?`).run(
    lock?.commit ?? null,
    lock?.commit ? (lsDate(lib.path, lock.commit)) : null,
    lock?.commit ? revCount(lib.path, `${lock.commit}..${libSha}`) : null,
    lock ? Object.keys(lock.skills).length : null,
    lock?.setup ? lock.setup.join(",") : null,
    manifest?.commit ?? null, manifest?.synced ?? null, kitBehind, kitStatus, kitEdited,
    legacy.join(",") || null,
    pkg?.scripts?.check ?? null,
    /bun run check\b/.test(wfText) ? 1 : 0,
    r.name,
  );

  // Configs, routines, shops.
  const insCfg = db.prepare("INSERT INTO configs VALUES (?, ?, ?, ?)");
  const insRoutine = db.prepare("INSERT INTO routines VALUES (?, ?, ?, ?)");
  for (const e of tree) {
    let m = /^clients\/([^/]+)\/configs\/(.+)\.json$/.exec(e.path);
    if (m) { insCfg.run(r.name, m[1], e.path, m[2]!.split("/")[0]); continue; }
    m = /^configs\/(.+)\.json$/.exec(e.path);
    if (m) { insCfg.run(r.name, r.client ?? null, e.path, m[1]!.split("/")[0]); continue; }
    m = /^skills\/([^/]+)\/routine\.md$/.exec(e.path);
    if (m) { insRoutine.run(r.name, e.path, m[1], null); continue; }
    m = /^clients\/([^/]+)\/routines\.md$/.exec(e.path);
    if (m) insRoutine.run(r.name, e.path, null, m[1]);
  }
  const insShop = db.prepare("INSERT INTO shops VALUES (?, ?, ?, ?)");
  for (const c of roster?.clients ?? []) insShop.run(r.name, c.slug ?? null, c.display_name ?? null, c.cruva_shop_id ?? null);
  void fleet;
}

const dateCache = new Map<string, string | null>();
function lsDate(cwd: string, sha: string): string | null {
  const k = `${cwd}:${sha}`;
  if (!dateCache.has(k)) {
    try { dateCache.set(k, resolveRef(cwd, sha).date); } catch { dateCache.set(k, null); }
  }
  return dateCache.get(k)!;
}

const canonCache = new Map<string, Hist | null>();
function indexShared(
  db: Database, fleet: Fleet, r: RepoEntry, tree: TreeEntry[],
  trees: Map<string, { entry: RepoEntry; sha: string; tree: TreeEntry[] }>,
): void {
  const ins = db.prepare("INSERT INTO shared_copies VALUES (?, ?, ?, ?, ?, ?)");
  for (const e of tree) {
    const def = sharedLibFor(fleet, e.path);
    if (!def) continue;
    let status = "n/a", date: string | null = null;
    if (def.canon) {
      const key = `${def.canon.repo}:${def.canon.path}`;
      if (!canonCache.has(key)) {
        const src = trees.get(def.canon.repo);
        canonCache.set(key, src
          ? buildHist(history(src.entry.path, src.sha, [def.canon.path]), lsTree(src.entry.path, src.sha, [def.canon.path]))
          : null);
      }
      const h = canonCache.get(key);
      if (h) {
        const c = classifyBlob(h, def.canon.path, e.blob);
        status = c.status === "current" ? "canon" : c.status === "behind" ? "older canon" : "other";
        date = c.v?.date ?? null;
      }
    }
    ins.run(def.name, r.name, e.path, e.blob, status, date);
  }
}

/** Forget cached source history between index runs in one process (tests build several fleets). */
export function resetCaches(): void {
  canonCache.clear();
  dateCache.clear();
}
