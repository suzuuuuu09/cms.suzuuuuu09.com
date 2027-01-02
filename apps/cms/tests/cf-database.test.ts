import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  type CfStatement,
  createCfDatabase,
  createCfExecutor,
} from "../scripts/d1-migration/cf-database";
import { MigrationError } from "../scripts/d1-migration/migration";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "cf-db-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("createCfDatabase", () => {
  it("runs first, all, run, and batch with string parameters only", async () => {
    const sent: CfStatement[][] = [];
    const db = createCfDatabase(async (statements) => {
      sent.push(statements);
      return statements.map((_, index) => ({
        results: index === 0 ? [{ id: "row-1" }] : [],
        success: true,
        meta: { changes: 1 },
      }));
    });

    expect(await db.prepare("SELECT id FROM t WHERE id = ?").bind("a").first()).toEqual({
      id: "row-1",
    });
    expect(await db.prepare("SELECT id FROM t").all()).toEqual({
      results: [{ id: "row-1" }],
      meta: { changes: 1 },
    });
    expect(await db.prepare("DELETE FROM t").run()).toEqual({
      results: [{ id: "row-1" }],
      meta: { changes: 1 },
    });
    expect(
      await db.batch([
        db.prepare("INSERT INTO t VALUES (?)").bind("x"),
        db.prepare("INSERT INTO t VALUES (?)").bind("y"),
      ]),
    ).toEqual([
      { results: [{ id: "row-1" }], meta: { changes: 1 } },
      { results: [], meta: { changes: 1 } },
    ]);
    expect(await db.batch([])).toEqual([]);

    expect(sent).toEqual([
      [{ sql: "SELECT id FROM t WHERE id = ?", params: ["a"] }],
      [{ sql: "SELECT id FROM t" }],
      [{ sql: "DELETE FROM t" }],
      [
        { sql: "INSERT INTO t VALUES (?)", params: ["x"] },
        { sql: "INSERT INTO t VALUES (?)", params: ["y"] },
      ],
    ]);
  });

  it("rejects non-string bound parameters", () => {
    const db = createCfDatabase(async () => []);

    for (const value of [1, null, undefined, true, {}]) {
      expect(() => db.prepare("SELECT ?").bind(value)).toThrow();
    }
  });

  it("rejects malformed, mismatched-length, or failed responses", async () => {
    const badShape = createCfDatabase(async () => ({ results: [] }));
    await expect(badShape.prepare("SELECT 1").first()).rejects.toThrow();

    const wrongLength = createCfDatabase(async () => [
      { results: [], success: true, meta: { changes: 0 } },
    ]);
    await expect(
      wrongLength.batch([wrongLength.prepare("SELECT 1"), wrongLength.prepare("SELECT 2")]),
    ).rejects.toThrow();

    const failed = createCfDatabase(async () => [
      { results: [], success: false, meta: { changes: 0 } },
    ]);
    await expect(failed.prepare("SELECT 1").run()).rejects.toThrow();
  });
});

describe("createCfExecutor", () => {
  it("writes a 0600 temp file inside a 0700 dir and removes it after execution", async () => {
    const dir = makeTempDir();
    const cfScript = join(dir, "mock-cf.mjs");
    const recordFile = join(dir, "observed.json");
    writeFileSync(
      cfScript,
      `
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const batchArg = process.argv[6];
const filePath = batchArg.slice(1);
const parentDir = dirname(filePath);
writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
  args: process.argv.slice(2, 6),
  dirMode: statSync(parentDir).mode & 0o777,
  fileMode: statSync(filePath).mode & 0o777,
  filePath,
  parentDir,
  content: JSON.parse(readFileSync(filePath, "utf8")),
}));
process.stdout.write(JSON.stringify([{ results: [{ ok: 1 }], success: true, meta: { changes: 0 } }]));
`,
      "utf8",
    );

    const execute = createCfExecutor(cfScript, "db-test");
    const result = await execute([{ sql: "SELECT 1 AS ok", params: ["secret-body"] }]);

    expect(result).toEqual([{ results: [{ ok: 1 }], success: true, meta: { changes: 0 } }]);
    const observed = JSON.parse((await import("node:fs")).readFileSync(recordFile, "utf8")) as {
      args: string[];
      dirMode: number;
      fileMode: number;
      filePath: string;
      parentDir: string;
      content: CfStatement[];
    };
    expect(observed.args).toEqual(["d1", "query", "db-test", "--batch"]);
    expect(observed.dirMode).toBe(0o700);
    expect(observed.fileMode).toBe(0o600);
    expect(observed.content).toEqual([{ sql: "SELECT 1 AS ok", params: ["secret-body"] }]);
    expect(existsSync(observed.filePath)).toBe(false);
    expect(existsSync(observed.parentDir)).toBe(false);
  });

  it("hides stdout, stderr, and cause on failure and cleans up the temp file", async () => {
    const dir = makeTempDir();
    const cfScript = join(dir, "fail-cf.mjs");
    const recordFile = join(dir, "parent.txt");
    writeFileSync(
      cfScript,
      `
import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
writeFileSync(${JSON.stringify(recordFile)}, dirname(process.argv[6].slice(1)));
process.stdout.write("SECRET_ACCOUNT_ID_AND_BODY");
process.stderr.write("PRIVATE_STDERR_BODY");
process.exit(42);
`,
      "utf8",
    );

    const execute = createCfExecutor(cfScript, "db-test");
    const error = await execute([{ sql: "SELECT ?", params: ["secret"] }]).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(MigrationError);
    expect((error as MigrationError).message).toContain("42");
    expect((error as MigrationError).message).not.toContain("SECRET_ACCOUNT_ID_AND_BODY");
    expect((error as MigrationError).message).not.toContain("PRIVATE_STDERR_BODY");
    expect((error as MigrationError).message).not.toContain("secret");
    expect((error as Error).cause).toBeUndefined();

    const parentDir = (await import("node:fs")).readFileSync(recordFile, "utf8");
    expect(existsSync(parentDir)).toBe(false);
  });

  it("reports invalid JSON stdout without leaking output or cause", async () => {
    const dir = makeTempDir();
    const cfScript = join(dir, "bad-json-cf.mjs");
    writeFileSync(cfScript, `process.stdout.write("NOT_JSON_SECRET_BODY");\n`, "utf8");

    const execute = createCfExecutor(cfScript, "db-test");
    const error = await execute([{ sql: "SELECT 1" }]).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(MigrationError);
    expect((error as MigrationError).message).not.toContain("NOT_JSON_SECRET_BODY");
    expect((error as Error).cause).toBeUndefined();
  });
});
