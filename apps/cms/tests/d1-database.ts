import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach } from "vite-plus/test";
import type { DraftsDatabase } from "@/server/d1/database";

const SCHEMA_SQL = await import("node:fs").then((fs) =>
  fs.readFileSync(resolve(import.meta.dirname, "../sql/d1-schema.sql"), "utf8"),
);
const SCHEMA_STATEMENTS = SCHEMA_SQL.split(";")
  .map((statement) => statement.trim())
  .filter((statement) => statement.length > 0);

export interface TestD1 {
  readonly db: DraftsDatabase;
  setMode(mode: "github" | "frozen" | "d1"): Promise<void>;
  reset(): Promise<void>;
}

export function useTestD1(): TestD1 {
  let storageDir = "";
  let miniflare: Miniflare | undefined;
  let database: DraftsDatabase | undefined;

  async function reset() {
    if (!database) {
      throw new Error("Test D1 database is not started.");
    }
    await database.batch([
      database.prepare("DELETE FROM drafts"),
      database.prepare("DELETE FROM versions"),
      database.prepare("DELETE FROM jobs"),
      database.prepare("DELETE FROM store_state"),
      database.prepare("INSERT INTO store_state (id, mode) VALUES (1, 'd1')"),
    ]);
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), "d1-draft-store-"));
    miniflare = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: "export default { fetch() { return new Response('ok'); } };",
        compatibilityDate: "2026-02-24",
        d1Databases: { DRAFTS_DB: "drafts-test" },
        resourcePersistencePath: storageDir,
      }),
    );
    database = (await miniflare.getD1Database("DRAFTS_DB")) as unknown as DraftsDatabase;
    await database.batch(SCHEMA_STATEMENTS.map((sql) => database!.prepare(sql)));
  });

  beforeEach(async () => {
    await reset();
  });

  afterAll(async () => {
    await miniflare?.dispose();
    miniflare = undefined;
    database = undefined;
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  return {
    get db() {
      if (!database) {
        throw new Error("Test D1 database is not started.");
      }
      return database;
    },
    async setMode(mode) {
      if (!database) {
        throw new Error("Test D1 database is not started.");
      }
      await database.prepare("UPDATE store_state SET mode = ? WHERE id = 1").bind(mode).run();
    },
    reset,
  };
}
