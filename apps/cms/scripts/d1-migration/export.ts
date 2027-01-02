import { type DraftsDatabase, readStoreMode } from "@/server/d1/database";
import { MigrationError } from "./migration";
import {
  countRows,
  type DumpRows,
  readDump,
  readTable,
  type RestoreSummary,
  type Row,
  rowValues,
  sealDump,
  TABLE_NAMES,
  type TableName,
  TABLES,
} from "./restore";

const INVENTORY_PAGE_SIZE = 1000;
const ROW_ID_COLUMNS = { versions: "id", drafts: "revision", jobs: "commit_oid" } as const;

type Inventory = Record<TableName, string[]>;

function inventoryEntry(table: TableName, row: Row, bytes: unknown): string {
  return JSON.stringify([
    row[TABLES[table].key],
    row[ROW_ID_COLUMNS[table]],
    row.lifecycle_id,
    bytes,
  ]);
}

async function readInventory(db: DraftsDatabase): Promise<Inventory> {
  const read = async (table: TableName) => {
    const rows = await readTable(
      db,
      table,
      `${TABLES[table].key}, ${ROW_ID_COLUMNS[table]}, lifecycle_id, LENGTH(CAST(text AS BLOB)) AS bytes`,
      INVENTORY_PAGE_SIZE,
    );
    return rows.map((row) => inventoryEntry(table, row, row.bytes));
  };

  return {
    versions: await read("versions"),
    drafts: await read("drafts"),
    jobs: await read("jobs"),
  };
}

function inventoryOf(rows: DumpRows): Inventory {
  const list = (table: TableName) =>
    rows[table].map((row) =>
      inventoryEntry(table, row, row.text === null ? null : Buffer.byteLength(String(row.text))),
    );
  return { versions: list("versions"), drafts: list("drafts"), jobs: list("jobs") };
}

function assertKnownColumns(rows: DumpRows) {
  for (const table of TABLE_NAMES) {
    const known = [...TABLES[table].columns].sort().join();
    if (rows[table].some((row) => Object.keys(row).sort().join() !== known)) {
      throw new MigrationError(
        `${table} の列が、このツールの知っている列と違います。書き出していません。`,
      );
    }
  }
}

function quote(value: string | number | null | undefined): string {
  if (typeof value === "number") {
    return String(value);
  }
  if (typeof value !== "string") {
    return "NULL";
  }
  return value.includes("\0")
    ? `CAST(X'${Buffer.from(value).toString("hex")}' AS TEXT)`
    : `'${value.replaceAll("'", "''")}'`;
}

function toSql(schema: string, mode: string, rows: DumpRows): string {
  const inserts = TABLE_NAMES.flatMap((table) => {
    const { columns } = TABLES[table];
    return rows[table].map(
      (row) =>
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((column) => quote(row[column])).join(", ")});`,
    );
  });
  return sealDump(
    [
      schema.trim(),
      `UPDATE store_state SET mode = ${quote(mode)} WHERE id = 1;`,
      ...inserts,
      "",
    ].join("\n"),
  );
}

export async function exportDump(
  db: DraftsDatabase,
  schema: string,
): Promise<{ sql: string; summary: RestoreSummary }> {
  const mode = await readStoreMode(db);
  const before = JSON.stringify(await readInventory(db));
  const rows: DumpRows = {
    versions: await readTable(db, "versions", "*"),
    drafts: await readTable(db, "drafts", "*"),
    jobs: await readTable(db, "jobs", "*"),
  };
  const counts = {
    versions: await countRows(db, "versions"),
    drafts: await countRows(db, "drafts"),
    jobs: await countRows(db, "jobs"),
  };
  const after = JSON.stringify(await readInventory(db));

  if (before !== after) {
    throw new MigrationError(
      "読んでいる間に下書きが変わりました。書き出していません。保存が終わってから、もう一度実行してください。",
    );
  }
  assertKnownColumns(rows);
  if (
    JSON.stringify(inventoryOf(rows)) !== before ||
    TABLE_NAMES.some((table) => counts[table] !== rows[table].length)
  ) {
    throw new MigrationError(
      "読んだ件数か本文の長さが、データベースと一致しませんでした。書き出していません。",
    );
  }

  const sql = toSql(schema, mode, rows);
  const written = readDump(sql);
  for (const table of TABLE_NAMES) {
    const same =
      written[table].length === rows[table].length &&
      written[table].every(
        (row, index) => rowValues(table, row) === rowValues(table, rows[table][index]!),
      );
    if (!same) {
      throw new MigrationError(
        "SQLにした内容が、読んだ内容と一致しませんでした。書き出していません。",
      );
    }
  }

  return {
    sql,
    summary: {
      versions: rows.versions.length,
      drafts: rows.drafts.length,
      jobs: rows.jobs.length,
    },
  };
}
