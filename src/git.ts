import { spawnSync } from "bun";

export interface RunResult { ok: boolean; code: number; out: string; err: string }

/**
 * Environment for child processes with every GIT_* variable removed. Inside a git hook, git sets
 * GIT_DIR and GIT_INDEX_FILE; a child git would then act on the hook's repo, not the one named.
 */
export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k, v]) => !k.startsWith("GIT_") && v !== undefined),
  ) as Record<string, string>;
  return { ...env, ...extra };
}

export function run(cmd: string[], cwd: string, opts: { stdin?: Uint8Array; timeoutMs?: number; env?: Record<string, string> } = {}): RunResult {
  const r = spawnSync(cmd, {
    cwd, stdout: "pipe", stderr: "pipe", env: opts.env ?? cleanEnv(),
    ...(opts.stdin ? { stdin: opts.stdin } : {}),
    ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
  });
  return { ok: r.exitCode === 0, code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
}

export function git(cwd: string, args: string[], stdin?: Uint8Array): RunResult {
  return run(["git", "-c", "core.quotePath=false", "-C", cwd, ...args], cwd, stdin ? { stdin } : {});
}

export function gitOut(cwd: string, args: string[]): string {
  const r = git(cwd, args);
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${(r.err || r.out).trim()}`);
  return r.out.trim();
}

export function hasRemote(cwd: string): boolean {
  return git(cwd, ["remote", "get-url", "origin"]).ok;
}

export function fetchRepo(cwd: string): RunResult {
  return git(cwd, ["fetch", "--quiet", "--prune", "origin"]);
}

export interface Resolved { ref: string; sha: string; date: string }

/** Resolve the ref to read: the named one, else origin/main. */
export function resolveRef(cwd: string, wanted?: string): Resolved {
  const ref = wanted ?? "origin/main";
  const r = git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!r.ok) throw new Error(`${ref} does not exist in ${cwd}`);
  const sha = r.out.trim();
  return { ref, sha, date: gitOut(cwd, ["log", "-1", "--format=%cs", sha]) };
}

export function currentBranch(cwd: string): string {
  return git(cwd, ["branch", "--show-current"]).out.trim();
}

export interface TreeEntry { mode: string; type: string; blob: string; path: string }

export function lsTree(cwd: string, sha: string, paths: string[] = []): TreeEntry[] {
  const r = git(cwd, ["ls-tree", "-r", "-z", "--full-tree", sha, ...(paths.length ? ["--", ...paths] : [])]);
  if (!r.ok) throw new Error(`git ls-tree ${sha} failed in ${cwd}: ${r.err.trim()}`);
  const out: TreeEntry[] = [];
  for (const rec of r.out.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    const [mode, type, blob] = rec.slice(0, tab).split(" ");
    out.push({ mode: mode!, type: type!, blob: blob!, path: rec.slice(tab + 1) });
  }
  return out;
}

/** Contents of many blobs in one git process. Missing blobs are left out. */
export function catBlobs(cwd: string, blobs: string[]): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const uniq = [...new Set(blobs)];
  if (!uniq.length) return out;
  const r = spawnSync(["git", "-C", cwd, "cat-file", "--batch"], {
    stdin: Buffer.from(uniq.join("\n") + "\n"), stdout: "pipe", stderr: "pipe", env: cleanEnv(),
  });
  const buf = Buffer.from(r.stdout);
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf(10, i);
    if (nl < 0) break;
    const [sha, type, size] = buf.subarray(i, nl).toString().split(" ");
    if (type === "missing" || size === undefined) { i = nl + 1; continue; }
    const n = Number(size);
    out.set(sha!, buf.subarray(nl + 1, nl + 1 + n));
    i = nl + 1 + n + 1;
  }
  return out;
}

export function catBlob(cwd: string, blob: string): Buffer | undefined {
  return catBlobs(cwd, [blob]).get(blob);
}

/** The file at path in a commit, or undefined. */
export function showFile(cwd: string, sha: string, path: string): Buffer | undefined {
  const e = lsTree(cwd, sha, [path]).find((t) => t.path === path);
  return e ? catBlob(cwd, e.blob) : undefined;
}

export interface Version { path: string; blob: string; commit: string; date: string }

/** Every version a path held on a ref's history, oldest first. Deletions are left out. */
export function history(cwd: string, ref: string, pathspecs: string[]): Version[] {
  const r = git(cwd, ["log", "--reverse", "--format=C %H %cs", "--raw", "--no-abbrev", "--no-renames", ref, "--", ...pathspecs]);
  if (!r.ok) throw new Error(`git log failed in ${cwd}: ${r.err.trim()}`);
  const out: Version[] = [];
  let commit = "", date = "";
  for (const line of r.out.split("\n")) {
    if (line.startsWith("C ")) { [, commit, date] = line.split(" ") as [string, string, string]; continue; }
    if (!line.startsWith(":")) continue;
    const tab = line.indexOf("\t");
    const parts = line.slice(0, tab).split(" ");
    const blob = parts[3]!;
    if (/^0+$/.test(blob)) continue;
    out.push({ path: line.slice(tab + 1), blob, commit, date });
  }
  return out;
}

export function revCount(cwd: string, range: string): number | null {
  const r = git(cwd, ["rev-list", "--count", range]);
  return r.ok ? Number(r.out.trim()) : null;
}

/** Files containing a fixed string at a commit. */
export function grepFiles(cwd: string, sha: string, needle: string, pathspecs: string[] = []): string[] {
  const r = git(cwd, ["grep", "-l", "-F", "-I", needle, sha, "--", ...(pathspecs.length ? pathspecs : ["."]), ":(exclude)**/node_modules/**"]);
  if (r.code === 1) return [];
  if (!r.ok) throw new Error(`git grep failed in ${cwd}: ${r.err.trim()}`);
  return r.out.split("\n").filter(Boolean).map((l) => l.slice(sha.length + 1));
}
