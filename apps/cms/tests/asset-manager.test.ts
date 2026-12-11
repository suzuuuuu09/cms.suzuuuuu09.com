import { extractReferencedAssetKeys, type ReferencingArticle } from "@cms/api-contract/assets";
import { CmsApiHttpError, type CmsErrorCode } from "@cms/api-contract/schemas";
import { describe, expect, it } from "vite-plus/test";
import {
  createAssetManager,
  createInMemoryAssetIndex,
  type AssetIndexStore,
} from "@/server/r2/asset-manager";
import type { AssetBucket } from "@/server/r2/asset-upload";
import type { IndexedAsset } from "@/server/r2/asset-index";
import type { ReservationResult, R2Write } from "@/server/r2/write-ledger";
import { FakeAssetBucket, fakeReserve, type FakeReserve } from "./fake-asset-bucket";

const KEY_A = "assets/alpha-post-1000.webp";
const KEY_B = "assets/beta-post-2000.webp";
const KEY_C = "assets/gamma-post-3000.webp";
const VIDEO_KEY = "assets/video-post-4000.mp4";

function videoEntry(key: string, uploadedAt: number): IndexedAsset {
  return { key, scope: "draft", size: 456, contentType: "video/mp4", uploadedAt };
}

function entry(key: string, uploadedAt: number): IndexedAsset {
  return { key, scope: "draft", size: 123, contentType: "image/webp", uploadedAt };
}

interface Setup {
  bucket: FakeAssetBucket;
  index: AssetIndexStore;
  reserve: FakeReserve;
  manager: ReturnType<typeof createAssetManager>;
  articleLoads: () => number;
}

function setup(
  overrides: {
    articles?: ReferencingArticle[];
    reserve?: FakeReserve;
    bucket?: FakeAssetBucket;
    index?: AssetIndexStore;
    reserveR2Write?: (write: R2Write) => Promise<ReservationResult>;
  } = {},
): Setup {
  const bucket = overrides.bucket ?? new FakeAssetBucket();
  const index = overrides.index ?? createInMemoryAssetIndex();
  const reserve = overrides.reserve ?? fakeReserve();
  let loads = 0;
  const manager = createAssetManager({
    bucket,
    reserveR2Write: overrides.reserveR2Write ?? reserve.reserveR2Write,
    assetIndex: index,
    loadAllArticles: async () => {
      loads += 1;
      return overrides.articles ?? [];
    },
  });
  return { bucket, index, reserve, manager, articleLoads: () => loads };
}

async function errorOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  try {
    await promise;
  } catch (error) {
    return error as CmsApiHttpError;
  }
  throw new Error("Expected the operation to fail.");
}

function expectError(error: CmsApiHttpError, status: number, code: CmsErrorCode): void {
  expect(error.status).toBe(status);
  expect(error.code).toBe(code);
}

describe("asset manager over the index (ADR-072)", () => {
  it("lists from the index alone, calling neither R2 nor the article store", async () => {
    const { bucket, index, manager, articleLoads } = setup();
    await index.record(entry(KEY_A, 1000));
    await index.record(entry(KEY_B, 2000));
    bucket.seed(KEY_C, "stored but unindexed");

    const listed = await manager.listAssets({});

    expect(listed.map((item) => item.key)).toEqual([KEY_B, KEY_A]);
    expect(bucket.gets).toEqual([]);
    expect(bucket.heads).toEqual([]);
    expect(bucket.puts).toEqual([]);
    expect(bucket.deletes).toEqual([]);
    expect(bucket.listCalls).toEqual([]);
    expect(articleLoads()).toBe(0);
  });

  it("filters the list by scope and case-insensitive query through the index", async () => {
    const { index, manager } = setup();
    await index.record(entry(KEY_A, 1000));
    await index.record({ ...entry(KEY_B, 2000), scope: "public" });

    expect(await manager.listAssets({ q: "ALPHA" })).toEqual([entry(KEY_A, 1000)]);
    expect(await manager.listAssets({ scope: "public" })).toEqual([
      { ...entry(KEY_B, 2000), scope: "public" },
    ]);
  });

  it("extracts wiki embeds, plain asset paths, and frontmatter references conservatively", () => {
    const references = extractReferencedAssetKeys([
      {
        id: "blog/one.md",
        body: [
          "![[assets/alpha-post-1000.webp]]",
          "![[beta-post-2000.webp|300]]",
          "![alt](assets/gamma-post-3000.webp)",
          "```\n![[in-code-4000.webp]]\n```",
        ].join("\n"),
        frontmatterRaw: "cover: assets/epsilon-post-5000.webp\n",
      },
      {
        id: "blog/two.md",
        body: "again assets/alpha-post-1000.webp. See https://content.example/assets/zeta-post-6000.webp",
        frontmatterRaw: "title: Two\n",
      },
    ]);

    expect(references.get(KEY_A)).toEqual(["blog/one.md", "blog/two.md"]);
    expect(references.get(KEY_B)).toEqual(["blog/one.md"]);
    expect(references.get(KEY_C)).toEqual(["blog/one.md"]);
    expect(references.get("assets/in-code-4000.webp")).toEqual(["blog/one.md"]);
    expect(references.get("assets/epsilon-post-5000.webp")).toEqual(["blog/one.md"]);
    expect(references.get("assets/zeta-post-6000.webp")).toEqual(["blog/two.md"]);
  });

  it("returns only indexed drafts no current article references as orphans", async () => {
    const { index, manager } = setup({
      articles: [
        {
          id: "blog/one.md",
          body: `![[alpha-post-1000.webp]] and ![x](assets/${KEY_B.slice("assets/".length)})`,
          frontmatterRaw: "title: One\n",
        },
      ],
    });
    await index.record(entry(KEY_A, 1000));
    await index.record(entry(KEY_B, 2000));
    await index.record(entry(KEY_C, 3000));

    const orphans = await manager.listOrphanAssets();

    expect(orphans).toEqual([entry(KEY_C, 3000)]);
  });

  it("does not list a thumbnail-only frontmatter reference as an orphan, and refuses its deletion", async () => {
    const { bucket, index, manager } = setup({
      articles: [
        {
          id: "product/one.md",
          body: "no image in the body",
          frontmatterRaw: 'thumbnail: "![[alpha-post-1000.webp]]"\n',
        },
      ],
    });
    bucket.seed(KEY_A, "image");
    await index.record(entry(KEY_A, 1000));
    await index.record(entry(KEY_B, 2000));

    expect(await manager.listOrphanAssets()).toEqual([entry(KEY_B, 2000)]);

    const error = await errorOf(manager.deleteAsset({ key: KEY_A }));
    expectError(error, 409, "ASSET_IN_USE");
    expect(error.details).toEqual({ referencedBy: ["product/one.md"] });
    expect(bucket.deletes).toEqual([]);
    expect(bucket.objects.has(KEY_A)).toBe(true);
  });

  it("still sees a published draft as an orphan once no article references it (ADR-092)", async () => {
    const { index, manager } = setup({ articles: [] });
    // Publishing records the same key under "public" while the draft object
    // stays in the draft bucket (ADR-083); neither row may overwrite the other.
    await index.record(entry(KEY_A, 1000));
    await index.record({ ...entry(KEY_A, 2000), scope: "public" });

    expect(await manager.listAssets({ scope: "draft" })).toEqual([entry(KEY_A, 1000)]);
    expect(await manager.listAssets({ scope: "public" })).toEqual([
      { ...entry(KEY_A, 2000), scope: "public" },
    ]);
    expect(await manager.listOrphanAssets()).toEqual([entry(KEY_A, 1000)]);
  });

  it("keeps the public row when deleting the draft body of a key also indexed public (ADR-092)", async () => {
    const { bucket, index, manager } = setup({ articles: [] });
    bucket.seed(KEY_A, "image");
    await index.record(entry(KEY_A, 1000));
    await index.record({ ...entry(KEY_A, 2000), scope: "public" });

    const result = await manager.deleteAsset({ key: KEY_A });

    expect(result).toEqual({ deleted: true, key: KEY_A });
    expect(bucket.deletes).toEqual([KEY_A]);
    expect(await index.list()).toEqual([{ ...entry(KEY_A, 2000), scope: "public" }]);
  });

  it("refuses to delete a referenced asset with 409 and keeps the body and row", async () => {
    const { bucket, index, manager } = setup({
      articles: [
        {
          id: "blog/one.md",
          body: `![[alpha-post-1000.webp]]`,
          frontmatterRaw: "title: One\n",
        },
        {
          id: "blog/two.md",
          body: "none",
          frontmatterRaw: `cover: assets/${KEY_A.slice("assets/".length)}\n`,
        },
      ],
    });
    bucket.seed(KEY_A, "image");
    await index.record(entry(KEY_A, 1000));

    const error = await errorOf(manager.deleteAsset({ key: KEY_A }));

    expectError(error, 409, "ASSET_IN_USE");
    expect(error.details).toEqual({ referencedBy: ["blog/one.md", "blog/two.md"] });
    expect(bucket.deletes).toEqual([]);
    expect(bucket.objects.has(KEY_A)).toBe(true);
    expect(await index.list()).toEqual([entry(KEY_A, 1000)]);
  });

  it("deletes only the orphan body, keeps idempotency records, and drops the index row", async () => {
    const { bucket, index, manager } = setup({ articles: [] });
    const recordKey = `idempotency/assets/${"a".repeat(64)}.json`;
    bucket.seed(KEY_A, "image");
    bucket.seed(recordKey, JSON.stringify({ inputSha256: "b".repeat(64), assetKey: KEY_A }));
    await index.record(entry(KEY_A, 1000));

    const result = await manager.deleteAsset({ key: KEY_A });

    expect(result).toEqual({ deleted: true, key: KEY_A });
    expect(bucket.deletes).toEqual([KEY_A]);
    expect(bucket.objects.has(KEY_A)).toBe(false);
    expect(bucket.objects.has(recordKey)).toBe(true);
    expect(await index.list()).toEqual([]);
  });

  it("rejects a key no upload created with 400 before reading articles or R2", async () => {
    const { bucket, manager, articleLoads } = setup();

    const error = await errorOf(manager.deleteAsset({ key: "idempotency/assets/x.json" }));

    expectError(error, 400, "VALIDATION_ERROR");
    expect(bucket.deletes).toEqual([]);
    expect(articleLoads()).toBe(0);
  });

  it("answers 503 when the bucket has no delete", async () => {
    const bucket: AssetBucket = {
      head: async () => null,
      get: async () => null,
      put: async () => null,
    };
    const { manager } = setup({ bucket: bucket as unknown as FakeAssetBucket });

    const error = await errorOf(manager.deleteAsset({ key: KEY_A }));

    expectError(error, 503, "ASSET_STORAGE_UNAVAILABLE");
  });

  it("rebuilds the draft scope page by page, reserving each page and skipping foreign keys", async () => {
    const { bucket, index, reserve, manager } = setup();
    bucket.listPageSize = 2;
    bucket.seed(KEY_A, "a", undefined, "image/webp", new Date(1000));
    bucket.seed(KEY_B, "bb", undefined, "image/webp", new Date(2000));
    bucket.seed(KEY_C, "ccc", undefined, "image/webp", new Date(3000));
    bucket.seed("assets/not-an-upload.txt", "junk");
    bucket.seed(`idempotency/assets/${"a".repeat(64)}.json`, "{}");
    await index.record(entry("assets/stale-post-9000.webp", 9000));

    const result = await manager.rebuildAssetIndex();

    expect(result).toEqual({ scope: "draft", count: 3, pages: 2 });
    expect(reserve.calls).toEqual([
      { bytes: 0, classAOperations: 1 },
      { bytes: 0, classAOperations: 1 },
    ]);
    expect(bucket.listCalls.map((call) => call.prefix)).toEqual(["assets/", "assets/"]);
    expect(await index.list({ scope: "draft" })).toEqual([
      { key: KEY_C, scope: "draft", size: 3, contentType: "image/webp", uploadedAt: 3000 },
      { key: KEY_B, scope: "draft", size: 2, contentType: "image/webp", uploadedAt: 2000 },
      { key: KEY_A, scope: "draft", size: 1, contentType: "image/webp", uploadedAt: 1000 },
    ]);
  });

  it("keeps the public row when rebuilding a draft key that is already indexed public (ADR-092)", async () => {
    const { bucket, index, manager } = setup();
    bucket.seed(KEY_A, "a", undefined, "image/webp", new Date(1000));
    const publicRow = { ...entry(KEY_A, 2000), scope: "public" as const };
    await index.record(publicRow);

    const result = await manager.rebuildAssetIndex();

    expect(result).toEqual({ scope: "draft", count: 1, pages: 1 });
    expect(await index.list({ scope: "draft" })).toEqual([
      { key: KEY_A, scope: "draft", size: 1, contentType: "image/webp", uploadedAt: 1000 },
    ]);
    expect(await index.list({ scope: "public" })).toEqual([publicRow]);
  });

  it("stops the rebuild when the second page reservation is refused and keeps the index", async () => {
    const calls: R2Write[] = [];
    let page = 0;
    const { bucket, index, manager } = setup({
      reserveR2Write: async (write) => {
        calls.push(write);
        page += 1;
        return page === 1
          ? { ok: true as const, reservationId: 1 }
          : { ok: false as const, reason: "class-a-limit" as const };
      },
    });
    bucket.listPageSize = 1;
    bucket.seed(KEY_A, "a");
    bucket.seed(KEY_B, "b");
    await index.record(entry("assets/stale-post-9000.webp", 9000));

    const error = await errorOf(manager.rebuildAssetIndex());

    expectError(error, 503, "ASSET_STORAGE_UNAVAILABLE");
    expect(error.details).toEqual({ reason: "class-a-limit" });
    expect(calls).toEqual([
      { bytes: 0, classAOperations: 1 },
      { bytes: 0, classAOperations: 1 },
    ]);
    // The second page was never listed: its reservation came first.
    expect(bucket.listCalls).toHaveLength(1);
    expect(await index.list()).toEqual([entry("assets/stale-post-9000.webp", 9000)]);
  });

  it("stops the rebuild with 503 when reserving throws, listing nothing", async () => {
    const { bucket, index, manager } = setup({
      reserveR2Write: async () => {
        throw new Error("ledger unreadable");
      },
    });
    bucket.seed(KEY_A, "a");
    await index.record(entry("assets/stale-post-9000.webp", 9000));

    const error = await errorOf(manager.rebuildAssetIndex());

    expectError(error, 503, "ASSET_STORAGE_UNAVAILABLE");
    expect(error.details).toEqual({ reason: "usage-unavailable" });
    expect(bucket.listCalls).toEqual([]);
    expect(await index.list()).toEqual([entry("assets/stale-post-9000.webp", 9000)]);
  });

  it("treats a referenced .mp4 as in use and an unreferenced one as an orphan (ADR-080)", async () => {
    const referenced = setup({
      articles: [
        {
          id: "blog/one.md",
          body: `![[video-post-4000.mp4]]`,
          frontmatterRaw: "title: One\n",
        },
      ],
    });
    referenced.bucket.seed(VIDEO_KEY, "video");
    await referenced.index.record(videoEntry(VIDEO_KEY, 4000));

    expect(await referenced.manager.listOrphanAssets()).toEqual([]);
    const error = await errorOf(referenced.manager.deleteAsset({ key: VIDEO_KEY }));
    expectError(error, 409, "ASSET_IN_USE");
    expect(error.details).toEqual({ referencedBy: ["blog/one.md"] });
    expect(referenced.bucket.deletes).toEqual([]);

    const unreferenced = setup({ articles: [] });
    unreferenced.bucket.seed(VIDEO_KEY, "video");
    await unreferenced.index.record(videoEntry(VIDEO_KEY, 4000));

    expect(await unreferenced.manager.listOrphanAssets()).toEqual([videoEntry(VIDEO_KEY, 4000)]);
    expect(await unreferenced.manager.deleteAsset({ key: VIDEO_KEY })).toEqual({
      deleted: true,
      key: VIDEO_KEY,
    });
    expect(unreferenced.bucket.deletes).toEqual([VIDEO_KEY]);
  });

  it("rebuilds an .mp4 into the index with a video content type (ADR-080)", async () => {
    const { bucket, index, manager } = setup();
    // Stored without metadata: the type falls back to what the key promises.
    bucket.seed(VIDEO_KEY, "video-bytes", undefined, undefined, new Date(4000));

    const result = await manager.rebuildAssetIndex();

    expect(result).toEqual({ scope: "draft", count: 1, pages: 1 });
    expect(await index.list({ scope: "draft" })).toEqual([
      { key: VIDEO_KEY, scope: "draft", size: 11, contentType: "video/mp4", uploadedAt: 4000 },
    ]);
  });

  it("answers 503 when the bucket has no list", async () => {
    const bucket: AssetBucket = {
      head: async () => null,
      get: async () => null,
      put: async () => null,
    };
    const { manager } = setup({ bucket: bucket as unknown as FakeAssetBucket });

    const error = await errorOf(manager.rebuildAssetIndex());

    expectError(error, 503, "ASSET_STORAGE_UNAVAILABLE");
  });
});
