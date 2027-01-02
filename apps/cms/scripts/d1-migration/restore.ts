import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { DraftsDatabase } from "@/server/d1/database";
import { readStoreMode } from "@/server/d1/database";
import { MigrationError, MODE_GUARD, splitImportBatches } from "./migration";

const PAGE_SIZE = 10;
export const TABLES = {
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

export type TableName = keyof typeof TABLES;
export type Row = Record<string, string | number | null>;

export type DumpRows = Record<TableName, Row[]>;
export type RestoreSummary = Record<TableName, number>;

export const TABLE_NAMES = Object.keys(TABLES) as TableName[];

function dumpHeader(sql: string): string {
  return `-- cms-d1-export sha256=${createHash("sha256").update(sql).digest("hex")}`;
}

export function sealDump(sql: string): string {
  return `${dumpHeader(sql)}\n${sql}`;
}

function decodeTextBytes(row: Record<string, unknown>): Row {
  return Object.fromEntries(
    Object.entries(row).map(([column, value]) => [
      column,
      value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : (value as number | null),
    ]),
  );
}

export function readDump(dump: string): DumpRows {
  const sql = dump.slice(dump.indexOf("\n") + 1);
  if (dump !== sealDump(sql)) {
    throw new MigrationError(
      "このツールの export で作ったファイルではないか、途中で切れているか、書き換えられています。何も変更していません。",
    );
  }

  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(sql);
    const read = (table: TableName) => {
      const { columns, key } = TABLES[table];
      const select = columns.map((column) =>
        column === "seq" ? column : `CAST(${column} AS BLOB) AS ${column}`,
      );
      return sqlite
        .prepare(`SELECT ${select.join(", ")} FROM ${table} ORDER BY ${table}.${key}`)
        .all()
        .map(decodeTextBytes);
    };
    return { versions: read("versions"), drafts: read("drafts"), jobs: read("jobs") };
  } catch {
    throw new MigrationError("書き出したファイルを読み取れませんでした。何も変更していません。");
  } finally {
    sqlite.close();
  }
}

export function rowValues(table: TableName, row: Row): string {
  return JSON.stringify(TABLES[table].columns.map((column) => row[column]));
}

export async function readTable(
  db: DraftsDatabase,
  table: TableName,
  select: string,
  pageSize = PAGE_SIZE,
): Promise<Row[]> {
  const { key } = TABLES[table];
  const after = key === "seq" ? "CAST(? AS INTEGER)" : "?";
  const page = db.prepare(
    `SELECT ${select} FROM ${table} WHERE ${key} > ${after} ORDER BY ${key} LIMIT ${pageSize}`,
  );

  const rows: Row[] = [];
  for (;;) {
    const { results } = await page.bind(String(rows.at(-1)?.[key] ?? "")).all<Row>();
    if (results.length === 0) {
      return rows;
    }
    rows.push(...results);
  }
}

export async function countRows(db: DraftsDatabase, table: TableName): Promise<number> {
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
    const sql = `INSERT INTO ${table} (${columns.join(", ")}) SELECT ${values} WHERE ${MODE_GUARD}`;
    const statements = dump[table].map((row) => ({
      sql,
      params: [rowValues(table, row)],
      expectChange: true,
    }));

    for (const batch of splitImportBatches(statements)) {
      const results = await db.batch(batch.map(({ params }) => db.prepare(sql).bind(...params)));
      if (results.length !== batch.length || results.some((result) => result.meta.changes !== 1)) {
        throw new MigrationError(
          "復元の途中でmodeが変わったか、書き込めなかったため止めました。このデータベースは使わないでください。",
        );
      }
      done += batch.length;
      onProgress?.(done, total);
    }
  }

  for (const table of TABLE_NAMES) {
    const expected = dump[table];
    const actual = await readTable(db, table, TABLES[table].columns.join(", "));
    const matched =
      actual.length === expected.length &&
      actual.every((row, index) => rowValues(table, row) === rowValues(table, expected[index]!));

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
