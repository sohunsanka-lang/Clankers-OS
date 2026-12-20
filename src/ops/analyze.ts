import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { type Fleet, type RepoEntry, libraryOf } from "../fleet.ts";
import { catBlobs, history, lsTree, resolveRef, run } from "../git.ts";
import { buildHist, classifyBlob } from "../indexer.ts";

export type Verdict =
  | "same"        // identical to the library now
  | "behind"      // an older library version: the client is behind, nothing to bring back
  | "fix"         // a change with nothing client-specific in it: belongs in the library
  | "setting"     // only client-specific lines: belongs in the client's config, not the library
  | "mixed"       // both: a person decides
  | "conflict"    // the library changed the same lines since: a person decides
  | "client-file" // a file the library never had that looks like client data or config
  | "new-file";   // a file the library never had that looks like code or docs

export interface FileVerdict {
  path: string;
  libPath: string;
  verdict: Verdict;
  detail: string;
  added: number;
  removed: number;
  markerLines: string[];
  /** The library's current file with the client's change applied (fix, mixed). */
  merged?: Buffer;
  client?: Buffer;
}

export interface CopyAnalysis {
  repo: string;
  slug: string;
  root: string;
  sha: string;
  libSha: string;
  files: FileVerdict[];
  libraryOnly: string[];
}

const SETTING_PATH = /(^|\/)(configs?\/|fixtures\/|golden\/|data\/|deliverables\/)|(^|\/)config(\.[a-z]+)?\.json$|\.config\.json$/;

/** Words and ids that mark a line as client-specific. */
export function markersFor(db: Database | null, entry: RepoEntry): RegExp[] {
  const words = new Set<string>(entry.markers ?? []);
  if (entry.client) words.add(entry.client);
  if (db) {
    for (const s of db.query("SELECT client, display, shop_id FROM shops WHERE repo = ?").all(entry.name) as { client: string; display: string; shop_id: string }[]) {
      for (const w of [s.client, s.display, s.shop_id]) if (w && w.length > 2) words.add(w);
    }
  }
  const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [
    ...[...words].map((w) => new RegExp(`(^|[^A-Za-z0-9])${esc(w)}([^A-Za-z0-9]|$)`)),
    /\b[0-9a-f]{24}\b/, // a Cruva shop id
    /\b[CDGU](?=[A-Z0-9]*\d)[A-Z0-9]{8,11}\b/, // a Slack channel or user id
    /[a-z]{20}\.supabase\.co/, // a Supabase project
  ];
}

interface Tmp { dir: string; file: (name: string, b: Buffer) => string; done: () => void }
function tmp(): Tmp {
  const dir = mkdtempSync(join(tmpdir(), "forge-"));
  return {
    dir,
    file: (name, b) => { const p = join(dir, name); writeFileSync(p, b); return p; },
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function diffLines(a: string, b: string): { added: string[]; removed: string[] } {
  const r = run(["git", "diff", "--no-index", "--no-color", "-U0", a, b], "/");
  const added: string[] = [], removed: string[] = [];
  for (const l of r.out.split("\n")) {
    if (l.startsWith("+++ ") || l.startsWith("--- ")) continue;
    if (l.startsWith("+")) added.push(l.slice(1));
    else if (l.startsWith("-")) removed.push(l.slice(1));
  }
  return { added, removed };
}

/** library + (client - base). Returns the merged text and the number of conflicts. */
export function merge3(head: string, base: string, client: string): { text: Buffer; conflicts: number } {
  const r = Bun.spawnSync(["git", "merge-file", "-p", "-L", "library", "-L", "base", "-L", "client", head, base, client], { stdout: "pipe", stderr: "pipe" });
  const code = r.exitCode ?? -1;
  if (code < 0 || code > 127) throw new Error(`git merge-file failed: ${r.stderr.toString()}`);
  return { text: Buffer.from(r.stdout), conflicts: code };
}

export function analyzeCopy(fleet: Fleet, db: Database | null, entry: RepoEntry, slug: string, opts: { ref?: string } = {}): CopyAnalysis {
  const lib = libraryOf(fleet);
  const libRef = resolveRef(lib.path, lib.ref);
  const ref = resolveCopyRef(entry, opts.ref);
  const tree = lsTree(entry.path, ref.sha).filter((e) => e.mode !== "120000" && !e.path.includes("node_modules/"));
  const root = [`skills/${slug}`, `.claude/skills/${slug}`].find((r) => tree.some((e) => e.path.startsWith(r + "/")));
  if (!root) throw new Error(`${entry.name} has no copy of ${slug} at ${ref.ref}`);
  const copy = tree.filter((e) => e.path.startsWith(root + "/"));
  const libTree = lsTree(lib.path, libRef.sha, [`skills/${slug}`]);
  if (!libTree.length) throw new Error(`${slug} is not in the library; nothing to compare against`);
  const hist = buildHist(history(lib.path, libRef.sha, [`skills/${slug}`]), libTree);
  const markers = markersFor(db, entry);
  const isMarked = (l: string) => markers.some((m) => m.test(l));

  const clientBlobs = catBlobs(entry.path, copy.map((e) => e.blob));
  const libBlobs = catBlobs(lib.path, [...hist.byBlob.keys(), ...hist.head.values()]);
  const t = tmp();
  const files: FileVerdict[] = [];
  try {
    for (const e of copy) {
      const libPath = `skills/${slug}/${e.path.slice(root.length + 1)}`;
      const client = clientBlobs.get(e.blob)!;
      const c = classifyBlob(hist, libPath, e.blob);
      const base = { path: e.path, libPath, added: 0, removed: 0, markerLines: [] as string[], client };
      if (c.status === "current") { files.push({ ...base, verdict: "same", detail: "same as the library" }); continue; }
      if (c.status === "behind") { files.push({ ...base, verdict: "behind", detail: `an older library version (${c.v!.date})` }); continue; }
      if (c.status === "extra") {
        const setting = SETTING_PATH.test(libPath);
        files.push({ ...base, verdict: setting ? "client-file" : "new-file", detail: setting ? "client data or config the library never had" : "a file the library never had" });
        continue;
      }
      // Edited: find the library version it most likely started from (the smallest diff).
      const cf = t.file("client", client);
      const versions = [...new Map((hist.byPath.get(libPath) ?? []).map((v) => [v.blob, v])).values()].slice(-20);
      let best: { blob: string; date: string; size: number; d: { added: string[]; removed: string[] } } | null = null;
      for (const v of versions) {
        const d = diffLines(t.file(`v-${v.blob}`, libBlobs.get(v.blob)!), cf);
        const size = d.added.length + d.removed.length;
        if (!best || size < best.size) best = { blob: v.blob, date: v.date, size, d };
      }
      const headBlob = hist.head.get(libPath);
      if (!best) { files.push({ ...base, verdict: "new-file", detail: "no library history for this path" }); continue; }
      const marked = [...best.d.added, ...best.d.removed].filter(isMarked);
      const changed = best.d.added.length + best.d.removed.length;
      let verdict: Verdict = SETTING_PATH.test(libPath) || (marked.length && marked.length === changed) ? "setting" : marked.length ? "mixed" : "fix";
      let detail = `${best.d.added.length}+ ${best.d.removed.length}- against the library version of ${best.date}`;
      let merged: Buffer | undefined;
      // The same change made separately in the library: a text merge would keep both copies, so it is
      // clean as text and broken as code (two declarations of one function).
      const already = headBlob && headBlob !== best.blob && verdict !== "setting" ? alreadyInHead(libBlobs.get(best.blob)!, libBlobs.get(headBlob)!, best.d.added) : null;
      if (!headBlob) {
        verdict = verdict === "setting" ? verdict : "conflict";
        detail += "; the library has since deleted this file";
      } else if (already) {
        verdict = "conflict";
        detail += `; the library already has ${already.have} of the ${already.of} lines this adds (the same change made there separately), so a merge would duplicate it`;
      } else if (verdict !== "setting") {
        if (headBlob === best.blob) merged = client;
        else {
          const m = merge3(t.file(`v-${headBlob}`, libBlobs.get(headBlob)!), t.file(`v-${best.blob}`, libBlobs.get(best.blob)!), cf);
          if (m.conflicts) { verdict = "conflict"; detail += `; the library changed the same lines since (${m.conflicts} conflict(s))`; }
          else { merged = m.text; detail += "; merged cleanly onto the library's current version"; }
        }
      }
      files.push({ ...base, verdict, detail, added: best.d.added.length, removed: best.d.removed.length, markerLines: marked.slice(0, 5), ...(merged ? { merged } : {}) });
    }
  } finally {
    t.done();
  }
  const have = new Set(files.map((f) => f.libPath));
  return { repo: entry.name, slug, root, sha: ref.sha, libSha: libRef.sha, files, libraryOnly: [...hist.head.keys()].filter((p) => !have.has(p)) };
}

/**
 * How many of the client's added lines the library's current version already has, counting only lines
 * with some substance that its starting version lacked. Null when too few to mean the change is there.
 */
export function alreadyInHead(base: Buffer, head: Buffer, added: string[]): { have: number; of: number } | null {
  const set = (b: Buffer) => new Set(b.toString("utf8").split("\n").map((l) => l.trim()));
  const baseLines = set(base);
  const headLines = set(head);
  const meaningful = added.map((l) => l.trim()).filter((l) => l.length > 3 && !baseLines.has(l));
  const have = meaningful.filter((l) => headLines.has(l)).length;
  return have >= 3 && have / meaningful.length >= 0.25 ? { have, of: meaningful.length } : null;
}

export function resolveCopyRef(entry: RepoEntry, ref?: string) {
  if (!ref) return resolveRef(entry.path, entry.ref);
  for (const r of [`origin/${ref}`, ref]) {
    try { return resolveRef(entry.path, r); } catch { /* try the next form */ }
  }
  throw new Error(`no branch or commit "${ref}" in ${entry.name}`);
}

export function verdictCounts(a: CopyAnalysis): Record<Verdict, number> {
  const n = { same: 0, behind: 0, fix: 0, setting: 0, mixed: 0, conflict: 0, "client-file": 0, "new-file": 0 } as Record<Verdict, number>;
  for (const f of a.files) n[f.verdict]++;
  return n;
}
