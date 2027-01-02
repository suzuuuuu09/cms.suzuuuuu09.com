import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createCfDatabase } from "../scripts/d1-migration/cf-database";
import { exportDump } from "../scripts/d1-migration/export";
import { MigrationError } from "../scripts/d1-migration/migration";
import { readDump, restoreDump, sealDump } from "../scripts/d1-migration/restore";
import { useTestD1 } from "./d1-database";

const SCHEMA = readFileSync(resolve(import.meta.dirname, "../sql/d1-schema.sql"), "utf8");
const LARGE = `${"あ".repeat(166_000)}\r\n'quoted' \\ "end" console.log("a\\nb\\r")\n`;
const TIME = "2027-01-02T00:00:00.000Z";

const d1 = useTestD1();

function quote(value: string | number | null): string {
  if (value === null) return "NULL";
  return typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`;
}

function insert(table: string, values: Array<string | number | null>): string {
  return `INSERT INTO "${table}" VALUES(${values.map(quote).join(",")});`;
}

const DUMP_SQL = [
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
const DUMP = sealDump(DUMP_SQL);

async function rows(table: string) {
  return (await d1.db.prepare(`SELECT * FROM ${table}`).all()).results;
}

describe("restoring an exported D1 database", () => {
  it("restores every row unchanged, including a body too long for one SQL statement", async () => {
    await d1.setMode("github");
    const source = new DatabaseSync(":memory:");
    source.exec(DUMP_SQL);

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
    const before = await Promise.all(["versions", "drafts", "jobs", "store_state"].map(rows));
    await expect(restoreDump(d1.db, dump)).rejects.toThrow(MigrationError);
    expect(await Promise.all(["versions", "drafts", "jobs", "store_state"].map(rows))).toEqual(
      before,
    );
  });

  it("stops when mode becomes d1 during the restore and leaves no rows", async () => {
    await d1.setMode("github");
    const dump = readDump(DUMP);
    const db = {
      prepare: d1.db.prepare.bind(d1.db),
      async batch<T>(statements: Parameters<typeof d1.db.batch>[0]) {
        await d1.setMode("d1");
        return d1.db.batch<T>(statements);
      },
    };

    await expect(restoreDump(db, dump)).rejects.toThrow(
      "復元の途中でmodeが変わったか、書き込めなかったため止めました。このデータベースは使わないでください。",
    );

    expect(await Promise.all(["versions", "drafts", "jobs"].map(rows))).toEqual([[], [], []]);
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
    expect(() => readDump(sealDump("CREATE TABLE other (id TEXT);"))).toThrow(MigrationError);
    expect(() => readDump(sealDump("not sql"))).toThrow(MigrationError);
  });

  it("refuses a file made by another tool, cut short, or damaged", () => {
    const damaged = Buffer.from(DUMP);
    damaged[damaged.length - 20] = 0xff;
    const refused = [DUMP_SQL, DUMP.slice(0, DUMP.lastIndexOf("INSERT")), damaged.toString("utf8")];
    for (const dump of refused) {
      expect(() => readDump(dump)).toThrow(MigrationError);
    }
  });
});

describe("exporting a D1 database", () => {
  const saveDuringRead = (change: () => Promise<unknown>) => {
    let pending = true;
    return {
      batch: d1.db.batch.bind(d1.db),
      prepare(sql: string) {
        if (sql.startsWith("SELECT * FROM drafts")) {
          const statement = d1.db.prepare(sql);
          return {
            ...statement,
            bind: (...values: unknown[]) => ({
              ...statement,
              all: async <T>() => {
                if (pending) {
                  pending = false;
                  await change();
                }
                return await statement.bind(...values).all<T>();
              },
            }),
          };
        }
        return d1.db.prepare(sql);
      },
    };
  };
  const alterResults = (sqlStart: string, alter: (row: Record<string, unknown>) => unknown) =>
    createCfDatabase(async (statements) => {
      const results = await d1.db.batch<Record<string, unknown>>(
        statements.map(({ sql, params }) => d1.db.prepare(sql).bind(...(params ?? []))),
      );
      return results.map(({ results: rows, meta }, index) => ({
        results: statements[index]!.sql.startsWith(sqlStart) ? rows.map(alter) : rows,
        meta,
        success: true,
      }));
    });

  async function fill() {
    await d1.setMode("github");
    await restoreDump(d1.db, readDump(DUMP));
    await d1.setMode("d1");
  }

  it("writes SQL that restores every row and records the mode, while the CMS is in use", async () => {
    await fill();

    const { sql, summary } = await exportDump(d1.db, SCHEMA);

    expect(summary).toEqual({ versions: 2, drafts: 1, jobs: 1 });
    expect(readDump(sql)).toEqual(readDump(DUMP));
    const restored = new DatabaseSync(":memory:");
    restored.exec(sql);
    expect({ ...restored.prepare("SELECT * FROM store_state").get() }).toEqual({
      id: 1,
      mode: "d1",
    });
  });

  it("keeps a body with a NUL character through export and restore", async () => {
    const text = "前\0後\n";
    await d1.setMode("github");
    await d1.db
      .prepare(
        "INSERT INTO versions (id, article_id, lifecycle_id, text, actor, created_at) VALUES ('n', 'blog/nul.md', 'l1', CAST(? AS TEXT), 'web', ?)",
      )
      .bind(text, TIME)
      .run();
    const { sql } = await exportDump(d1.db, SCHEMA);
    await d1.reset();
    await d1.setMode("github");
    await restoreDump(d1.db, readDump(sql));
    expect(await rows("versions")).toMatchObject([{ id: "n", text }]);
  });

  it("refuses when an import replaces only the lifecycle while the tables are being read", async () => {
    await fill();
    const db = saveDuringRead(() =>
      d1.db.batch([
        d1.db.prepare("UPDATE drafts SET lifecycle_id = 'l9'"),
        d1.db.prepare("UPDATE versions SET lifecycle_id = 'l9' WHERE seq = 7"),
      ]),
    );
    await expect(exportDump(db, SCHEMA)).rejects.toThrow("下書きが変わりました");
  });

  it("refuses rows that paging cannot reach instead of leaving them out", async () => {
    await fill();
    await d1.db.prepare("UPDATE versions SET seq = 0 WHERE seq = 3").run();
    await expect(exportDump(d1.db, SCHEMA)).rejects.toThrow("件数");
  });

  it("reads every page", async () => {
    const rows = Array.from({ length: 25 }, (_, index) =>
      insert("versions", [
        index + 1,
        `v${index}`,
        "blog/a.md",
        "l1",
        `本文${index}`,
        "web",
        null,
        TIME,
      ]),
    );
    const dump = readDump(sealDump([SCHEMA, ...rows].join("\n")));
    await d1.setMode("github");
    await restoreDump(d1.db, dump);
    expect(readDump((await exportDump(d1.db, SCHEMA)).sql)).toEqual(dump);
  });

  it("refuses when a draft is saved while the tables are being read", async () => {
    await fill();
    const db = saveDuringRead(() =>
      d1.db.batch([
        d1.db.prepare("UPDATE drafts SET revision = 'v1:d:new', text = text || 'x'"),
        d1.db
          .prepare(
            "INSERT INTO versions (id, article_id, lifecycle_id, text, actor, created_at) VALUES ('new', 'blog/large.md', 'l2', 'x', 'web', ?)",
          )
          .bind(TIME),
      ]),
    );
    await expect(exportDump(db, SCHEMA)).rejects.toThrow("下書きが変わりました");
  });

  it("refuses a body that arrives shorter than it is stored", async () => {
    await fill();
    const db = alterResults("SELECT * FROM versions", (row) => ({
      ...row,
      text: String(row.text).slice(0, -1),
    }));
    await expect(exportDump(db, SCHEMA)).rejects.toThrow("本文の長さ");
  });

  it("refuses a table with a column it does not know", async () => {
    await fill();
    const db = alterResults("SELECT * FROM drafts", (row) => ({ ...row, added_later: "x" }));
    await expect(exportDump(db, SCHEMA)).rejects.toThrow("列");
  });

  it("exports and restores a draft that is not yet in versions without losing any text", async () => {
    const unsavedText = '未版の本文 日本語\r\nconsole.log("a\\nb")';
    const rowsSql = [
      SCHEMA.replace("'github')", "'d1')"),
      insert("versions", [1, "a".repeat(40), "blog/a.md", "l1", "v0", "web", null, TIME]),
      insert("drafts", ["blog/a.md", `v1:d:${"b".repeat(40)}`, unsavedText, "l1", TIME, "web"]),
    ].join("\n");
    const dump = readDump(sealDump(rowsSql));
    await d1.setMode("github");
    await restoreDump(d1.db, dump);

    const exported = await exportDump(d1.db, SCHEMA);
    const reloaded = readDump(exported.sql);
    expect(reloaded.versions).toHaveLength(1);
    expect(reloaded.drafts).toHaveLength(1);
    expect(reloaded.drafts[0]?.text).toBe(unsavedText);

    await d1.reset();
    await d1.setMode("github");
    await restoreDump(d1.db, reloaded);
    expect(await rows("drafts")).toEqual([
      {
        article_id: "blog/a.md",
        revision: `v1:d:${"b".repeat(40)}`,
        text: unsavedText,
        lifecycle_id: "l1",
        updated_at: TIME,
        updated_by: "web",
      },
    ]);
  });
});
