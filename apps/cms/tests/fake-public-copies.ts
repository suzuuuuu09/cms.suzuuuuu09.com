import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { createAssetIndex } from "@/server/r2/asset-index";
import { createPublicCopies, type PublicCopyStore } from "@/server/r2/public-copies";
import type { LedgerSql } from "@/server/r2/write-ledger";

export interface PublicCopyRow {
  key: string;
  unused_since: number | null;
  deleting_until: number | null;
}

export function createLedgerSql(db: DatabaseSync): LedgerSql {
  return {
    exec: (query, ...params) => {
      const rows = db.prepare(query).all(...(params as SQLInputValue[]));
      return { toArray: () => rows };
    },
  };
}

export function createTransaction(db: DatabaseSync): (fn: () => void) => void {
  return (fn) => {
    db.exec("BEGIN");
    try {
      fn();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
}

/**
 * Node SQLite wrapper around the real `createAssetIndex` and
 * `createPublicCopies` implementations, with an injectable clock so tests can
 * advance time without duplicating any tracking logic.
 */
export function createFakePublicCopies(now: () => number = Date.now) {
  const db = new DatabaseSync(":memory:");
  const sql = createLedgerSql(db);
  const transaction = createTransaction(db);
  const assetIndex = createAssetIndex(sql, transaction);
  let raw = createPublicCopies(sql, transaction);

  const store: PublicCopyStore = {
    protect: async (keys) => raw.protect(keys, now()),
    track: async (key) => raw.track(key),
    beginSweep: async (limit) => raw.beginSweep(limit, now()),
    finishSweep: async (results) => raw.finishSweep(results, now()),
  };

  return {
    db,
    sql,
    assetIndex,
    store,
    get raw() {
      return raw;
    },
    reopen() {
      raw = createPublicCopies(sql, transaction);
      return raw;
    },
    rows(): PublicCopyRow[] {
      return db
        .prepare("SELECT key, unused_since, deleting_until FROM public_copies ORDER BY key")
        .all() as unknown as PublicCopyRow[];
    },
  };
}
