import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createCfDatabase } from "../scripts/d1-migration/cf-database";
import { MigrationError } from "../scripts/d1-migration/migration";
import { readDump, restoreDump } from "../scripts/d1-migration/restore";
import { useTestD1 } from "./d1-database";

const SCHEMA = readFileSync(resolve(import.meta.dirname, "../sql/d1-schema.sql"), "utf8");
const LARGE = `${"あ".repeat(166_000)}\r\n'quoted' \\ "end"`;
const TIME = "2027-01-02T00:00:00.000Z";

const d1 = useTestD1();

function quote(value: string | number | null): string {
  if (value === null) return "NULL";
  return typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`;
}

function insert(table: string, values: Array<string | number | null>): string {
  return `INSERT INTO "${table}" VALUES(${values.map(quote).join(",")});`;
}

const DUMP = [
  "PRAGMA defer_foreign_keys=TRUE;",
  SCHEMA.replace("'github')", "'d1')"),
  insert("versions", [
    3,
    "a".repeat(40),
    "blog/日本語.md",
    "l1",
    "\uFEFF本文\r\n",
    "web",
    null,
    TIME,
  ]),
  insert("versions", [
    7,
    "b".repeat(40),
    "blog/large.md",
    "l2",
    LARGE,
    "cli",
    "c".repeat(40),
    TIME,
  ]),
  insert("drafts", ["blog/large.md", `v1:d:${"b".repeat(40)}`, LARGE, "l2", TIME, "cli"]),
  insert("jobs", ["blog/gone.md", "delete", "d", "e", null, "", "l3", "web", TIME]),
].join("\n");

async function rows(table: string) {
  return (await d1.db.prepare(`SELECT * FROM ${table}`).all()).results;
}

describe("restoring an exported D1 database", () => {
  it("restores every row unchanged, including a body too long for one SQL statement", async () => {
    await d1.setMode("github");
    const source = new DatabaseSync(":memory:");
    source.exec(DUMP);

    expect(await restoreDump(d1.db, readDump(DUMP))).toEqual({ versions: 2, drafts: 1, jobs: 1 });

    for (const table of ["versions", "drafts", "jobs"]) {
      const expected = source.prepare(`SELECT * FROM ${table}`).all();
      expect(await rows(table)).toEqual(expected.map((row) => ({ ...row })));
    }
    expect(await rows("store_state")).toEqual([{ id: 1, mode: "github" }]);
  });

  it("refuses a database that is in use or not empty, and changes nothing", async () => {
    const dump = readDump(DUMP);
    await expect(restoreDump(d1.db, dump)).rejects.toThrow(MigrationError);
    expect(await rows("versions")).toEqual([]);

    await d1.setMode("github");
    await restoreDump(d1.db, { versions: [], drafts: [], jobs: dump.jobs });
    await expect(restoreDump(d1.db, dump)).rejects.toThrow(MigrationError);
    expect(await rows("versions")).toEqual([]);
  });

  it("reports a restored row that differs from the dump", async () => {
    await d1.setMode("github");
    const dump = readDump(DUMP);
    const db = {
      prepare: d1.db.prepare.bind(d1.db),
      async batch<T>(statements: Parameters<typeof d1.db.batch>[0]) {
        const results = await d1.db.batch<T>(statements);
        await d1.db.prepare("UPDATE versions SET text = text || 'x' WHERE seq = 3").run();
        return results;
      },
    };
    await expect(restoreDump(db, dump)).rejects.toThrow("一致しません");
  });

  it("sends only string parameters, as the D1 REST API requires", async () => {
    await d1.setMode("github");
    const db = createCfDatabase(async (statements) => {
      const results = await d1.db.batch(
        statements.map(({ sql, params }) => {
          const statement = d1.db.prepare(sql);
          return params ? statement.bind(...params) : statement;
        }),
      );
      return results.map(({ results: found, meta }) => ({ results: found, meta, success: true }));
    });
    expect((await restoreDump(db, readDump(DUMP))).versions).toBe(2);
  });

  it("refuses a file that is not an export of the drafts database", () => {
    expect(() => readDump("CREATE TABLE other (id TEXT);")).toThrow(MigrationError);
    expect(() => readDump("not sql")).toThrow(MigrationError);
  });
});
