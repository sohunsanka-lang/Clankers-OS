import type { Database } from "bun:sqlite";
import { type Fleet, loadFleet } from "./fleet.ts";
import { type IndexReport, buildIndex } from "./indexer.ts";
import { openStore } from "./store.ts";

/** The map, building it (without a fetch) the first time. */
export function mapFor(fleet: Fleet): Database {
  let db = openStore(fleet.stateDir);
  if (!db) {
    buildIndex(fleet, { fetch: false });
    db = openStore(fleet.stateDir)!;
  }
  return db;
}

export function reindex(fleet: Fleet, fetch: boolean, log?: (m: string) => void): IndexReport {
  return buildIndex(fleet, { fetch, ...(log ? { log } : {}) });
}

export function describeIndex(r: IndexReport, fetch: boolean): string {
  return [
    `Indexed ${r.repos} repos in ${(r.ms / 1000).toFixed(1)}s${fetch ? " after fetching" : " (no fetch)"}.`,
    r.missing.length ? `Not indexed: ${r.missing.join(", ")}.` : "",
    r.fetchFailed.length ? `Fetch failed (indexed from the last fetch): ${r.fetchFailed.join(", ")}.` : "",
  ].filter(Boolean).join("\n");
}

export { loadFleet };
