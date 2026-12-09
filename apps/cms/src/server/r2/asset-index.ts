import type { LedgerSql } from "./write-ledger";

/**
 * Where an indexed asset lives (ADR-072). This PR writes only `"draft"`;
 * `"public"` is reserved for the Phase 5 public bucket so the table does
 * not need a migration when that arrives.
 */
export type AssetScope = "draft" | "public";

export interface IndexedAsset {
  key: string;
  scope: AssetScope;
  size: number;
  contentType: string;
  uploadedAt: number;
}

export interface AssetIndexListFilter {
  scope?: AssetScope;
  query?: string;
}

interface AssetIndexRow {
  key: string;
  scope: AssetScope;
  size: number;
  content_type: string;
  uploaded_at: number;
}

/**
 * The asset index inside the write coordinator's SQLite (ADR-072). It sits
 * beside the write ledger so listing assets never calls R2 (ADR-056): the
 * index is maintained on upload and rebuilt only on explicit request.
 */
export function createAssetIndex(sql: LedgerSql) {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS asset_index (
      key TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      size INTEGER NOT NULL,
      content_type TEXT NOT NULL,
      uploaded_at INTEGER NOT NULL
    )`,
  );

  function insert(entry: IndexedAsset): void {
    sql.exec(
      `INSERT INTO asset_index (key, scope, size, content_type, uploaded_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         scope = excluded.scope,
         size = excluded.size,
         content_type = excluded.content_type,
         uploaded_at = excluded.uploaded_at`,
      entry.key,
      entry.scope,
      entry.size,
      entry.contentType,
      entry.uploadedAt,
    );
  }

  return {
    /** Upserts one asset, so a rebuilt or re-uploaded key keeps a single row. */
    record(entry: IndexedAsset): void {
      insert(entry);
    },

    remove(key: string): void {
      sql.exec("DELETE FROM asset_index WHERE key = ?", key);
    },

    /**
     * Reads the index only. `query` is a case-insensitive substring match on
     * the key; results are newest first, then by key for a stable order.
     */
    list(filter: AssetIndexListFilter = {}): IndexedAsset[] {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.scope !== undefined) {
        clauses.push("scope = ?");
        params.push(filter.scope);
      }
      if (filter.query !== undefined && filter.query !== "") {
        clauses.push("INSTR(LOWER(key), LOWER(?)) > 0");
        params.push(filter.query);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = sql
        .exec(
          `SELECT key, scope, size, content_type, uploaded_at
           FROM asset_index ${where}
           ORDER BY uploaded_at DESC, key ASC`,
          ...params,
        )
        .toArray() as AssetIndexRow[];
      return rows.map((row) => ({
        key: row.key,
        scope: row.scope,
        size: row.size,
        contentType: row.content_type,
        uploadedAt: row.uploaded_at,
      }));
    },

    /**
     * Replaces one scope wholesale and nothing else. Synchronous on purpose:
     * the rebuild collects every page first, so no reader can see a scope
     * that is half deleted between the delete and the inserts.
     */
    replaceScope(scope: AssetScope, entries: IndexedAsset[]): void {
      sql.exec("DELETE FROM asset_index WHERE scope = ?", scope);
      for (const entry of entries) {
        insert({ ...entry, scope });
      }
    },
  };
}
