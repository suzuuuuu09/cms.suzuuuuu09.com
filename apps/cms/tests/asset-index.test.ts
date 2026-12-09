import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createAssetIndex, type IndexedAsset } from "@/server/r2/asset-index";
import type { LedgerSql } from "@/server/r2/write-ledger";

function openIndex() {
  const db = new DatabaseSync(":memory:");
  const sql: LedgerSql = {
    exec: (query, ...params) => {
      const rows = db.prepare(query).all(...(params as SQLInputValue[]));
      return { toArray: () => rows };
    },
  };
  return createAssetIndex(sql);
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

    index.remove("assets/post-1000.webp");

    expect(index.list().map((entry) => entry.key)).toEqual(["assets/post-2000.webp"]);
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
