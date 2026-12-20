import type { Database } from "bun:sqlite";
import { type Fleet, findRepo, sharedLibFor } from "./fleet.ts";
import { list, short, table } from "./format.ts";
import { git, showFile } from "./git.ts";
import { outline, section } from "./markdown.ts";
import { meta } from "./store.ts";

interface RepoRow {
  name: string; kind: string; path: string; github: string | null; client: string | null; ref: string; sha: string | null;
  date: string | null; present: number; note: string | null; branch: string | null;
  lock_commit: string | null; lock_date: string | null; lock_behind: number | null; lock_skills: number | null; lock_setup: string | null;
  kit_commit: string | null; kit_synced: string | null; kit_behind: number | null; kit_status: string | null; kit_edited: number | null;
  legacy_render: string | null; check_script: string | null; ci_runs_check: number | null;
}
interface CopyRow {
  repo: string; slug: string; root: string; in_library: number; status: string; files: number; current: number; behind: number;
  edited: number; extra: number; missing: number; oldest_match: string | null; pinned: number; lock_ok: number | null;
}

const repos = (db: Database) => db.query("SELECT * FROM repos").all() as RepoRow[];
const derived = (db: Database) => repos(db).filter((r) => r.kind === "template" || r.kind === "client");
export const repoRow = (db: Database, name: string) => db.query("SELECT * FROM repos WHERE name = ?").get(name) as RepoRow | null;
const copies = (db: Database, where: string, ...args: string[]) =>
  db.query(`SELECT * FROM skill_copies WHERE ${where} ORDER BY repo, slug`).all(...args) as CopyRow[];

function header(db: Database): string {
  const libSkills = (db.query("SELECT count(*) n FROM library_skills WHERE slug != '_template'").get() as { n: number }).n;
  return [
    `Library  ${meta(db, "library")} @ ${short(meta(db, "library_sha"))} (${meta(db, "library_date")}), ${libSkills} skills`,
    `Kit      ${meta(db, "kit")} @ ${short(meta(db, "kit_sha"))} (${meta(db, "kit_date")})`,
    `Map      built ${meta(db, "indexed_at")?.slice(0, 16).replace("T", " ")} UTC, ${meta(db, "fetched") === "yes" ? "after fetching every repo" : "without fetching (run index to refresh)"}`,
  ].join("\n");
}

function lockCell(db: Database, r: RepoRow): string {
  if (!r.lock_commit) return "none";
  const broken = copies(db, "repo = ? AND pinned = 1 AND lock_ok = 0", r.name).length;
  return `${short(r.lock_commit)}, ${r.lock_behind ?? "?"} behind${broken ? `, ${broken} pinned skill(s) not at the pin` : ""}`;
}

function kitCell(r: RepoRow): string {
  if (!r.kit_status) return "none";
  return `${r.kit_commit ?? "?"} ${r.kit_status}${r.kit_behind ? ` (${r.kit_behind} behind)` : ""}`;
}

export function status(db: Database): string {
  const rows = derived(db);
  const body = rows.map((r) => {
    if (!r.present) return [r.name, r.kind, r.note ?? "not indexed"];
    const cs = copies(db, "repo = ?", r.name);
    const libc = cs.filter((c) => c.in_library);
    const n = (s: string) => libc.filter((c) => c.status === s).length;
    const off = (db.query("SELECT count(*) n FROM shared_copies WHERE repo = ? AND status IN ('older canon', 'other')").get(r.name) as { n: number }).n;
    return [
      r.name, r.kind, lockCell(db, r), `${n("current")}/${n("behind")}/${n("edited")}`, cs.length - libc.length,
      kitCell(r), (r.legacy_render ?? "").replaceAll("lib/", "").replace(",", ", ") || "none", off,
    ];
  });
  const clients = rows.filter((r) => r.present);
  const locked = clients.filter((r) => r.lock_commit).length;
  const withEdits = clients.filter((r) => copies(db, "repo = ? AND status = 'edited'", r.name).length).length;
  const kitBehind = clients.filter((r) => r.kit_status && r.kit_status !== "current").length;
  return [
    header(db), "",
    table(["Repo", "Kind", "Lock", "Library skills cur/behind/edited", "Own skills", "Kit", "Old render code", "Shared files off master"], body),
    "",
    `${locked} of ${clients.length} repos pin their skills with a lock. ${withEdits} carry library skills edited by hand.`,
    `${kitBehind} repos have a report kit that is behind or edited. Run drift <skill|shared-lib> or client <name> for detail.`,
  ].join("\n");
}

function sharedNames(fleet: Fleet): string[] {
  return fleet.sharedLibs.map((d) => d.name);
}

export function drift(db: Database, fleet: Fleet, name: string): string {
  const def = fleet.sharedLibs.find((d) => d.name === name) ?? sharedLibFor(fleet, name);
  if (def) {
    const rows = db.query(`SELECT blob, status, canon_date, repo, path FROM shared_copies WHERE lib = ? ORDER BY status, blob`).all(def.name) as
      { blob: string; status: string; canon_date: string | null; repo: string; path: string }[];
    const groups = new Map<string, typeof rows>();
    for (const r of rows) (groups.get(r.blob) ?? groups.set(r.blob, []).get(r.blob)!).push(r);
    let k = 0;
    const body = [...groups.values()].sort((a, b) => b.length - a.length).map((g) => {
      const s = g[0]!;
      const label = s.status === "canon" ? "master (current)" : s.status === "older canon" ? `older master (${s.canon_date})` : `variant ${String.fromCharCode(65 + k++)}`;
      const byRepo = new Map<string, number>();
      for (const r of g) byRepo.set(r.repo, (byRepo.get(r.repo) ?? 0) + 1);
      return [label, short(s.blob), g.length, list([...byRepo].map(([r, n]) => (n > 1 ? `${r} (${n})` : r)), 4)];
    });
    return [
      `${def.name}: ${rows.length} copies in ${new Set(rows.map((r) => r.repo)).size} repos, ${groups.size} different versions.`,
      def.canon ? `Master: ${def.canon.repo}:${def.canon.path}` : `No master is set${def.note ? ` (${def.note})` : ""}.`,
      "", table(["Version", "Blob", "Copies", "Where"], body),
    ].join("\n");
  }
  const lib = db.query("SELECT * FROM library_skills WHERE slug = ?").get(name) as { slug: string; last_date: string; last_commit: string } | null;
  const cs = copies(db, "slug = ?", name);
  if (!lib && !cs.length) throw new Error(`"${name}" is not a library skill, a skill in any repo, or a shared file (${sharedNames(fleet).join(", ")})`);
  const body = cs.map((c) => {
    const edited = (db.query("SELECT lib_path FROM file_status WHERE repo = ? AND root = ? AND status = 'edited'").all(c.repo, c.root) as { lib_path: string }[])
      .map((f) => f.lib_path.replace(`skills/${name}/`, ""));
    return [c.repo, c.root.startsWith(".claude") ? ".claude/skills" : "skills", c.status, c.pinned ? (c.lock_ok === 0 ? "pinned, not at pin" : "pinned") : "", c.behind, c.missing, c.extra, list(edited, 3)];
  });
  return [
    lib ? `${name}: library last changed ${lib.last_date} (${short(lib.last_commit)}).` : `${name}: not in the library; it lives only in client repos.`,
    "", table(["Repo", "Copy", "Status", "Lock", "Behind", "Missing", "Extra", "Edited files"], body),
  ].join("\n");
}

export function where(db: Database, slug: string): string {
  const lib = db.query("SELECT * FROM library_skills WHERE slug = ?").get(slug) as { description: string; last_date: string } | null;
  const cs = copies(db, "slug = ?", slug);
  if (!lib && !cs.length) throw new Error(`no skill "${slug}" in the library or any repo`);
  const cfg = db.query("SELECT repo, path FROM configs WHERE skill = ?").all(slug) as { repo: string; path: string }[];
  const rts = db.query("SELECT repo, path FROM routines WHERE skill = ?").all(slug) as { repo: string; path: string }[];
  const body = cs.map((c) => [c.repo, c.status, c.pinned ? "yes" : "no", cfg.filter((x) => x.repo === c.repo).length, rts.some((x) => x.repo === c.repo) ? "yes" : "no"]);
  return [
    lib ? `${slug} (library, last changed ${lib.last_date})\n${lib.description}` : `${slug} is not in the library.`,
    "", table(["Repo", "Status", "Pinned", "Configs", "Routine"], body),
  ].join("\n");
}

export function impact(db: Database, fleet: Fleet, target: string): string {
  const def = fleet.sharedLibs.find((d) => d.name === target) ?? sharedLibFor(fleet, target);
  const present = repos(db).filter((r) => r.present && r.sha);
  if (def) {
    const rows = db.query("SELECT repo, path FROM shared_copies WHERE lib = ?").all(def.name) as { repo: string; path: string }[];
    const users = new Map<string, Set<string>>();
    const add = (repo: string, path: string) => {
      const m = /^(?:\.claude\/)?skills\/([^/]+)\//.exec(path);
      (users.get(repo) ?? users.set(repo, new Set()).get(repo)!).add(m ? m[1]! : `(repo) ${path.split("/").slice(0, 2).join("/")}`);
    };
    for (const r of rows) add(r.repo, r.path);
    if (def.importStem) {
      for (const r of present) for (const p of importers(r.path, r.sha!, def.importStem)) add(r.name, p);
    }
    const body = [...users].sort().map(([repo, s]) => [repo, s.size, list([...s].sort(), 8)]);
    const skills = new Set([...users.values()].flatMap((s) => [...s].filter((x) => !x.startsWith("(repo)"))));
    return [
      `Changing ${def.name} reaches ${users.size} repos and ${skills.size} skills (copies of the file, plus code that imports it).`,
      def.canon ? `Change it once at ${def.canon.repo}:${def.canon.path}, then roll it out.` : `There is no single master to change yet${def.note ? `: ${def.note}` : ""}.`,
      "", table(["Repo", "Skills / places", "Which"], body),
    ].join("\n");
  }
  if (db.query("SELECT 1 FROM library_skills WHERE slug = ?").get(target) || copies(db, "slug = ?", target).length) {
    return `Changing the ${target} skill reaches every repo that runs it:\n\n${where(db, target)}`;
  }
  const hits: string[][] = [];
  for (const r of present) {
    const r2 = git(r.path, ["grep", "-l", "-F", "-I", target, r.sha!, "--", ".", ":(exclude)**/node_modules/**"]);
    const files = r2.out.split("\n").filter(Boolean).map((l) => l.slice(r.sha!.length + 1));
    if (files.length) hits.push([r.name, String(files.length), list(files, 4)]);
  }
  return [`Text search for "${target}" (not a skill or shared file, so this is a plain text match on each repo's main):`, "",
    hits.length ? table(["Repo", "Files", "Examples"], hits) : "no matches"].join("\n");
}

function importers(cwd: string, sha: string, stem: string): string[] {
  const pattern = `from ['"][^'"]*${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^'"]*['"]`;
  const r = git(cwd, ["grep", "-l", "-E", "-I", pattern, sha, "--", "*.ts", ":(exclude)**/node_modules/**"]);
  return r.out.split("\n").filter(Boolean).map((l) => l.slice(sha.length + 1));
}

export function client(db: Database, fleet: Fleet, name: string): string {
  const entry = findRepo(fleet, name);
  const r = repoRow(db, entry.name);
  if (!r?.present) throw new Error(`${entry.name} is not indexed: ${r?.note ?? "run index"}`);
  const cs = copies(db, "repo = ?", r.name);
  const shops = db.query("SELECT client, display, shop_id FROM shops WHERE repo = ?").all(r.name) as { client: string; display: string; shop_id: string }[];
  const cfg = db.query("SELECT skill, count(*) n FROM configs WHERE repo = ? GROUP BY skill").all(r.name) as { skill: string; n: number }[];
  const rts = db.query("SELECT path FROM routines WHERE repo = ?").all(r.name) as { path: string }[];
  const off = db.query("SELECT lib, count(*) n, count(DISTINCT blob) v FROM shared_copies WHERE repo = ? AND status IN ('older canon','other') GROUP BY lib").all(r.name) as { lib: string; n: number; v: number }[];
  const cfgFor = (s: string) => cfg.find((c) => c.skill === s)?.n ?? 0;
  return [
    `${r.name} (${r.kind}${r.client ? `, client ${r.client}` : ""}) ${r.ref} @ ${short(r.sha)} (${r.date})${r.note ? `\nNote: ${r.note}` : ""}`,
    `Checked out locally on: ${r.branch || "(detached)"}`,
    `Lock: ${lockCell(db, r)}${r.lock_setup ? `; setup skills: ${r.lock_setup}` : ""}`,
    `Kit: ${kitCell(r)}${r.kit_synced ? `, synced ${r.kit_synced}` : ""}. Old render code: ${r.legacy_render ?? "none"}.`,
    `Check script: ${r.check_script ? "yes" : "none"}; CI runs bun run check: ${r.ci_runs_check ? "yes" : "no"}.`,
    shops.length ? `Shops on the roster: ${shops.map((s) => `${s.display ?? s.client} (${s.client})`).join(", ")}` : "Shops on the roster: no clients/account-map.json",
    "", table(["Skill", "Status", "Pinned", "Behind", "Edited", "Extra", "Configs"],
      cs.map((c) => [c.slug + (c.root.startsWith(".claude") ? " (.claude)" : ""), c.status, c.pinned ? (c.lock_ok === 0 ? "not at pin" : "yes") : "", c.behind, c.edited, c.extra, cfgFor(c.slug)])),
    "", `Routines: ${rts.length ? rts.map((x) => x.path).join(", ") : "none"}`,
    `Shared files off master: ${off.length ? off.map((o) => `${o.lib} ${o.n} (${o.v} versions)`).join(", ") : "none"}`,
  ].join("\n");
}

export interface ShowOpts { section?: string; client?: string; file?: string; full?: boolean; config?: boolean }

export function show(db: Database, fleet: Fleet, slug: string, o: ShowOpts = {}): string {
  const repoName = o.client ? findRepo(fleet, o.client).name : (meta(db, "library") as string);
  const r = repoRow(db, repoName);
  if (!r?.sha) throw new Error(`${repoName} is not indexed`);
  if (o.config) {
    const cfg = db.query("SELECT path FROM configs WHERE repo = ? AND skill = ?").all(r.name, slug) as { path: string }[];
    if (!cfg.length) return `${r.name} has no config for ${slug}.`;
    return cfg.map((c) => `## ${c.path}\n${showFile(r.path, r.sha!, c.path)?.toString("utf8") ?? "(missing)"}`).join("\n\n");
  }
  const root = o.client
    ? (copies(db, "repo = ? AND slug = ?", r.name, slug).sort((a) => (a.root.startsWith("skills/") ? -1 : 1))[0]?.root)
    : `skills/${slug}`;
  if (!root) throw new Error(`${r.name} has no copy of ${slug}`);
  const path = `${root}/${o.file ?? "SKILL.md"}`;
  const text = showFile(r.path, r.sha, path)?.toString("utf8");
  if (text === undefined) throw new Error(`${path} not found in ${r.name} at ${short(r.sha)}`);
  const where = `${r.name}:${path} @ ${short(r.sha)}`;
  if (o.section) {
    const s = section(text, o.section);
    if (!s) return `No heading matching "${o.section}" in ${where}. Headings:\n${outline(text)}`;
    return `${where}\n\n${s}`;
  }
  if (o.full || !path.endsWith(".md")) return `${where}\n\n${text}`;
  const desc = /^---\n[\s\S]*?description:\s*(.*)\n[\s\S]*?---/.exec(text)?.[1] ?? "";
  return `${where} (${text.split("\n").length} lines)\n${desc}\n\nSections (ask for one with --section):\n${outline(text)}`;
}
