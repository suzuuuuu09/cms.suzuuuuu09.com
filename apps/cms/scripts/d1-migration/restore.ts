import { DatabaseSync } from "node:sqlite";
import type { DraftsDatabase } from "@/server/d1/database";
import { readStoreMode } from "@/server/d1/database";
import { MigrationError } from "./migration";

const PAGE_SIZE = 10;
const TABLES = {
  versions: {
    key: "seq",
    columns: [
      "seq",
      "id",
      "article_id",
      "lifecycle_id",
      "text",
      "actor",
      "restored_from",
      "created_at",
    ],
  },
  drafts: {
    key: "article_id",
    columns: ["article_id", "revision", "text", "lifecycle_id", "updated_at", "updated_by"],
  },
  jobs: {
    key: "article_id",
    columns: [
      "article_id",
      "kind",
      "commit_oid",
      "parent_oid",
      "draft_revision",
      "text",
      "lifecycle_id",
      "actor",
      "created_at",
    ],
  },
} as const;

type TableName = keyof typeof TABLES;
type Row = Record<string, string | number | null>;

export type DumpRows = Record<TableName, Row[]>;
export type RestoreSummary = Record<TableName, number>;

const TABLE_NAMES = Object.keys(TABLES) as TableName[];

export function readDump(sql: string): DumpRows {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(sql);
    const read = (table: TableName) =>
      sqlite
        .prepare(
          `SELECT ${TABLES[table].columns.join(", ")} FROM ${table} ORDER BY ${TABLES[table].key}`,
        )
        .all() as Row[];
    return { versions: read("versions"), drafts: read("drafts"), jobs: read("jobs") };
  } catch {
    throw new MigrationError("書き出したファイルを読み取れませんでした。何も変更していません。");
  } finally {
    sqlite.close();
  }
}

function rowValues(table: TableName, row: Row): string {
  return JSON.stringify(TABLES[table].columns.map((column) => row[column]));
}

async function countRows(db: DraftsDatabase, table: TableName): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return row?.n ?? 0;
}

export async function restoreDump(
  db: DraftsDatabase,
  dump: DumpRows,
  onProgress?: (done: number, total: number) => void,
): Promise<RestoreSummary> {
  if ((await readStoreMode(db)) === "d1") {
    throw new MigrationError("modeがd1のため復元を実行できません。何も変更していません。");
  }
  for (const table of TABLE_NAMES) {
    if ((await countRows(db, table)) !== 0) {
      throw new MigrationError(
        "復元先が空ではありません。表だけを作った空のデータベースを指定してください。何も変更していません。",
      );
    }
  }

  const total = TABLE_NAMES.reduce((sum, table) => sum + dump[table].length, 0);
  let done = 0;
  for (const table of TABLE_NAMES) {
    const { columns } = TABLES[table];
    const values = columns.map((_, index) => `json_extract(?1, '$[${index}]')`).join(", ");
    const insert = db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) SELECT ${values}`);

    for (let start = 0; start < dump[table].length; start += PAGE_SIZE) {
      const rows = dump[table].slice(start, start + PAGE_SIZE);
      await db.batch(rows.map((row) => insert.bind(rowValues(table, row))));
      done += rows.length;
      onProgress?.(done, total);
    }
  }

  for (const table of TABLE_NAMES) {
    const { columns, key } = TABLES[table];
    const expected = dump[table];
    let matched = (await countRows(db, table)) === expected.length;

    for (let start = 0; matched && start < expected.length; start += PAGE_SIZE) {
      const { results } = await db
        .prepare(
          `SELECT ${columns.join(", ")} FROM ${table} ORDER BY ${key} LIMIT ${PAGE_SIZE} OFFSET ${start}`,
        )
        .all<Row>();
      matched = expected
        .slice(start, start + PAGE_SIZE)
        .every(
          (row, index) =>
            results[index] !== undefined &&
            rowValues(table, results[index]) === rowValues(table, row),
        );
    }

    if (!matched) {
      throw new MigrationError(
        "復元した内容が、書き出したファイルと一致しませんでした。このデータベースは使わないでください。",
      );
    }
  }

  return {
    versions: dump.versions.length,
    drafts: dump.drafts.length,
    jobs: dump.jobs.length,
  };
}
