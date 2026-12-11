import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createAssetIndex, type IndexedAsset } from "@/server/r2/asset-index";
import type { LedgerSql } from "@/server/r2/write-ledger";

function ledgerSql(db: DatabaseSync): LedgerSql {
  return {
    exec: (query, ...params) => {
      const rows = db.prepare(query).all(...(params as SQLInputValue[]));
      return { toArray: () => rows };
    },
  };
}

function openIndex() {
  // The in-memory DB needs no real transaction, but the runner is still passed
  // explicitly because createAssetIndex requires one (ADR-092).
  return createAssetIndex(ledgerSql(new DatabaseSync(":memory:")), (fn) => fn());
}

function asset(
  key: string,
  uploadedAt: number,
  scope: IndexedAsset["scope"] = "draft",
): IndexedAsset {
  return { key, scope, size: 100, contentType: "image/webp", uploadedAt };
}

describe("draft asset index in SQLite (ADR-072)", () => {
  it("records and lists newest first, breaking ties by key", () => {
    const index = openIndex();
    index.record(asset("assets/b-post-2000.webp", 2000));
    index.record(asset("assets/a-post-2000.webp", 2000));
    index.record(asset("assets/c-post-3000.webp", 3000));

    expect(index.list().map((entry) => entry.key)).toEqual([
      "assets/c-post-3000.webp",
      "assets/a-post-2000.webp",
      "assets/b-post-2000.webp",
    ]);
  });

  it("upserts on the key so a re-recorded asset keeps one row with fresh values", () => {
    const index = openIndex();
    index.record(asset("assets/post-1000.webp", 1000));
    index.record({ ...asset("assets/post-1000.webp", 2000), size: 42 });

    expect(index.list()).toEqual([
      {
        key: "assets/post-1000.webp",
        scope: "draft",
        size: 42,
        contentType: "image/webp",
        uploadedAt: 2000,
      },
    ]);
  });

  it("searches keys case-insensitively by substring and filters by scope", () => {
    const index = openIndex();
    index.record(asset("assets/hello-world-1000.webp", 1000));
    index.record(asset("assets/OTHER-2000.webp", 2000));
    index.record(asset("assets/hello-public-3000.webp", 3000, "public"));

    expect(index.list({ query: "HELLO" }).map((entry) => entry.key)).toEqual([
      "assets/hello-public-3000.webp",
      "assets/hello-world-1000.webp",
    ]);
    expect(index.list({ scope: "draft", query: "hello" }).map((entry) => entry.key)).toEqual([
      "assets/hello-world-1000.webp",
    ]);
    expect(index.list({ scope: "public" }).map((entry) => entry.key)).toEqual([
      "assets/hello-public-3000.webp",
    ]);
  });

  it("searches `%` and `_` literally instead of as LIKE wildcards", () => {
    const index = openIndex();
    index.record(asset("assets/hello-world-1000.webp", 1000));
    index.record(asset("assets/percent%sign-2000.webp", 2000));
    index.record(asset("assets/under_score-3000.webp", 3000));

    expect(index.list({ query: "_" }).map((entry) => entry.key)).toEqual([
      "assets/under_score-3000.webp",
    ]);
    expect(index.list({ query: "%" }).map((entry) => entry.key)).toEqual([
      "assets/percent%sign-2000.webp",
    ]);
  });

  it("removes only the given key", () => {
    const index = openIndex();
    index.record(asset("assets/post-1000.webp", 1000));
    index.record(asset("assets/post-2000.webp", 2000));

    index.remove("assets/post-1000.webp", "draft");

    expect(index.list().map((entry) => entry.key)).toEqual(["assets/post-2000.webp"]);
  });

  it("keeps the same key in both scopes without overwriting either row (ADR-092)", () => {
    const index = openIndex();
    const key = "assets/post-1000.webp";
    index.record(asset(key, 1000));
    index.record({ ...asset(key, 2000, "public"), size: 42 });

    expect(index.list({ scope: "draft" })).toEqual([asset(key, 1000)]);
    expect(index.list({ scope: "public" })).toEqual([{ ...asset(key, 2000, "public"), size: 42 }]);
    expect(index.list().map((entry) => entry.scope)).toEqual(["public", "draft"]);

    // Re-recording one scope refreshes only that scope's row.
    index.record({ ...asset(key, 3000), size: 7 });

    expect(index.list({ scope: "draft" })).toEqual([{ ...asset(key, 3000), size: 7 }]);
    expect(index.list({ scope: "public" })).toEqual([{ ...asset(key, 2000, "public"), size: 42 }]);
  });

  it("removes only the given scope of a key held in both scopes (ADR-092)", () => {
    const index = openIndex();
    const key = "assets/post-1000.webp";
    index.record(asset(key, 1000));
    index.record(asset(key, 2000, "public"));

    index.remove(key, "draft");

    expect(index.list()).toEqual([asset(key, 2000, "public")]);
  });

  it("keeps the public row when the draft scope is replaced for the same key (ADR-092)", () => {
    const index = openIndex();
    const key = "assets/post-1000.webp";
    index.record(asset(key, 1000));
    index.record(asset(key, 2000, "public"));

    index.replaceScope("draft", [asset(key, 3000)]);

    expect(index.list({ scope: "draft" })).toEqual([asset(key, 3000)]);
    expect(index.list({ scope: "public" })).toEqual([asset(key, 2000, "public")]);
  });

  it("migrates a table created with the old single-column key, preserving its rows (ADR-092)", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
      `CREATE TABLE asset_index (
         key TEXT PRIMARY KEY,
         scope TEXT NOT NULL,
         size INTEGER NOT NULL,
         content_type TEXT NOT NULL,
         uploaded_at INTEGER NOT NULL
       )`,
    );
    db.prepare(
      "INSERT INTO asset_index (key, scope, size, content_type, uploaded_at) VALUES (?, ?, ?, ?, ?)",
    ).run("assets/draft-post-1000.webp", "draft", 100, "image/webp", 1000);
    db.prepare(
      "INSERT INTO asset_index (key, scope, size, content_type, uploaded_at) VALUES (?, ?, ?, ?, ?)",
    ).run("assets/public-post-2000.webp", "public", 200, "image/webp", 2000);
    // A leftover from an interrupted earlier attempt must not block the migration.
    db.exec("CREATE TABLE asset_index_new (key TEXT)");

    const sql = ledgerSql(db);
    let transactions = 0;
    const index = createAssetIndex(sql, (fn) => {
      transactions += 1;
      fn();
    });

    expect(transactions).toBe(1);
    expect(index.list({ scope: "draft" })).toEqual([asset("assets/draft-post-1000.webp", 1000)]);
    expect(index.list({ scope: "public" })).toEqual([
      { ...asset("assets/public-post-2000.webp", 2000, "public"), size: 200 },
    ]);

    // The migrated table has the composite key, so the same key can now be
    // recorded in the other scope instead of overwriting the kept row.
    index.record(asset("assets/draft-post-1000.webp", 3000, "public"));

    expect(index.list({ scope: "draft" })).toEqual([asset("assets/draft-post-1000.webp", 1000)]);
    expect(index.list({ scope: "public" }).map((entry) => entry.key)).toEqual([
      "assets/draft-post-1000.webp",
      "assets/public-post-2000.webp",
    ]);

    // Opening the migrated table again does not run the migration a second time.
    const reopened = createAssetIndex(sql, (fn) => {
      transactions += 1;
      fn();
    });
    expect(transactions).toBe(1);
    expect(reopened.list()).toHaveLength(3);
  });

  it("replaces one scope wholesale and leaves the other scope alone", () => {
    const index = openIndex();
    index.record(asset("assets/stale-1000.webp", 1000));
    index.record(asset("assets/public-1000.webp", 1000, "public"));

    index.replaceScope("draft", [asset("assets/fresh-2000.webp", 2000)]);

    expect(index.list({ scope: "draft" }).map((entry) => entry.key)).toEqual([
      "assets/fresh-2000.webp",
    ]);
    expect(index.list({ scope: "public" }).map((entry) => entry.key)).toEqual([
      "assets/public-1000.webp",
    ]);
  });
});
