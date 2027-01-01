import type { LedgerSql } from "./write-ledger";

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

const CREATE_ASSET_INDEX = (table: string) =>
  `CREATE TABLE ${table} (
     key TEXT NOT NULL,
     scope TEXT NOT NULL,
     size INTEGER NOT NULL,
     content_type TEXT NOT NULL,
     uploaded_at INTEGER NOT NULL,
     PRIMARY KEY (key, scope)
   )`;

/**
 * An existing table created with the old single-column key is rebuilt with the
 * composite key inside one transaction, because SQLite cannot widen a primary key
 * in place and a crash between the statements would otherwise lose the whole index.
 */
export function createAssetIndex(sql: LedgerSql, transaction: (fn: () => void) => void) {
  // PRAGMA table_info reports each column's position in the primary key, so
  // the composite key is recognized whatever spelling created the table.
  const columns = sql.exec("PRAGMA table_info(asset_index)").toArray() as {
    name: string;
    pk: number;
  }[];
  const pkOf = (name: string) => columns.find((column) => column.name === name)?.pk ?? 0;

  if (columns.length === 0) {
    sql.exec(CREATE_ASSET_INDEX("asset_index"));
  } else if (pkOf("key") !== 1 || pkOf("scope") !== 2) {
    transaction(() => {
      sql.exec("DROP TABLE IF EXISTS asset_index_new");
      sql.exec(CREATE_ASSET_INDEX("asset_index_new"));
      sql.exec(
        `INSERT INTO asset_index_new (key, scope, size, content_type, uploaded_at)
         SELECT key, scope, size, content_type, uploaded_at FROM asset_index`,
      );
      sql.exec("DROP TABLE asset_index");
      sql.exec("ALTER TABLE asset_index_new RENAME TO asset_index");
    });
  }

  function insert(entry: IndexedAsset): void {
    sql.exec(
      `INSERT INTO asset_index (key, scope, size, content_type, uploaded_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key, scope) DO UPDATE SET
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
    record(entry: IndexedAsset): void {
      insert(entry);
    },

    remove(key: string, scope: AssetScope): void {
      sql.exec("DELETE FROM asset_index WHERE key = ? AND scope = ?", key, scope);
    },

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
