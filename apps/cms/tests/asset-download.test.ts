import { CmsApiHttpError, type CmsErrorCode } from "@cms/api-contract/schemas";
import { describe, expect, it } from "vite-plus/test";
import { createAssetDownloader } from "@/server/r2/asset-download";
import { createAssetUploader } from "@/server/r2/asset-upload";
import { FakeAssetBucket, fakeReserve, webpBytes } from "./fake-asset-bucket";

const NOW = 1_700_000_000_000;
const SUFFIX = "0123abcd";
const KEY = `assets/my-post-${NOW}-${SUFFIX}.webp`;
const BODY = webpBytes("stored image");

async function streamBytes(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer());
}

async function errorOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  try {
    await promise;
  } catch (error) {
    return error as CmsApiHttpError;
  }
  throw new Error("Expected the download to fail.");
}

function expectError(error: CmsApiHttpError, status: number, code: CmsErrorCode): void {
  expect(error.status).toBe(status);
  expect(error.code).toBe(code);
}

describe("downloading one image from the private bucket (ADR-069)", () => {
  it("returns the stored bytes, content type, and etag with exactly one get and no head", async () => {
    const bucket = new FakeAssetBucket();
    bucket.seed(KEY, BODY, undefined, "image/webp");
    const getAsset = createAssetDownloader({ bucket });

    const result = await getAsset({ key: KEY });

    expect(await streamBytes(result.body)).toEqual(BODY);
    expect(result.contentType).toBe("image/webp");
    expect(result.etag).toBe(bucket.etagOf(KEY));
    expect(bucket.gets).toEqual([KEY]);
    expect(bucket.heads).toEqual([]);
  });

  it("falls back to application/octet-stream when nothing was stored as the content type", async () => {
    const bucket = new FakeAssetBucket();
    bucket.seed(KEY, BODY);
    const getAsset = createAssetDownloader({ bucket });

    const result = await getAsset({ key: KEY });

    expect(result.contentType).toBe("application/octet-stream");
    expect(await streamBytes(result.body)).toEqual(BODY);
  });

  it("answers 404 for a well-formed key that was never stored, after one get", async () => {
    const bucket = new FakeAssetBucket();
    const getAsset = createAssetDownloader({ bucket });

    const error = await errorOf(getAsset({ key: KEY }));

    expectError(error, 404, "NOT_FOUND");
    expect(bucket.gets).toEqual([KEY]);
    expect(bucket.heads).toEqual([]);
  });

  it.each([
    ["an idempotency record", `idempotency/assets/${"a".repeat(64)}.json`],
    ["a traversal", "../assets/my-post-1700000000000.webp"],
    ["a traversal inside the prefix", "assets/../my-post-1700000000000.webp"],
    ["uppercase letters", "assets/My-Post-1700000000000.webp"],
    ["a wrong extension", "assets/my-post-1700000000000.png"],
    ["no assets prefix", "my-post-1700000000000.webp"],
    ["no timestamp", "assets/my-post.webp"],
    ["a non-numeric timestamp", "assets/my-post-latest.webp"],
    ["an empty key", ""],
  ] as const)("rejects %s with 400 without reading the bucket", async (_label, key) => {
    const bucket = new FakeAssetBucket();
    bucket.seed(KEY, BODY, undefined, "image/webp");
    const getAsset = createAssetDownloader({ bucket });

    const error = await errorOf(getAsset({ key }));

    expectError(error, 400, "VALIDATION_ERROR");
    expect(bucket.gets).toEqual([]);
    expect(bucket.heads).toEqual([]);
  });

  it("returns a stored video with its video/mp4 content type (ADR-080)", async () => {
    const bucket = new FakeAssetBucket();
    const videoKey = `assets/my-post-${NOW}.mp4`;
    const videoBody = new TextEncoder().encode("stored video");
    bucket.seed(videoKey, videoBody, { sha256: "a".repeat(64) }, "video/mp4");
    const getAsset = createAssetDownloader({ bucket });

    const result = await getAsset({ key: videoKey });

    expect(await streamBytes(result.body)).toEqual(videoBody);
    expect(result.contentType).toBe("video/mp4");
    expect(bucket.gets).toEqual([videoKey]);
    expect(bucket.heads).toEqual([]);
  });

  it("answers 503 when the bucket binding is not configured", async () => {
    const getAsset = createAssetDownloader({});

    const error = await errorOf(getAsset({ key: KEY }));

    expectError(error, 503, "ASSET_STORAGE_UNAVAILABLE");
  });

  it("returns the exact bytes an upload stored, under the key the upload named", async () => {
    const bucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const upload = createAssetUploader({
      bucket,
      reserveR2Write: reserve.reserveR2Write,
      releaseReservedBytes: reserve.releaseReservedBytes,
      loadArticleFrontmatterRaw: async (articleId) =>
        articleId === "blog/my-post.md" ? `title: My Post\nslug: my-post\n` : null,
      now: () => NOW,
      randomSuffix: () => SUFFIX,
    });
    const getAsset = createAssetDownloader({ bucket });
    const body = webpBytes("round trip");

    const stored = await upload({
      articleId: "blog/my-post.md",
      contentType: "image/webp",
      idempotencyKey: "roundtrip-1",
      body,
    });
    bucket.gets.length = 0;
    bucket.heads.length = 0;

    const result = await getAsset({ key: stored.key });

    expect(stored.key).toBe(KEY);
    expect(await streamBytes(result.body)).toEqual(body);
    expect(result.contentType).toBe("image/webp");
    expect(bucket.gets).toEqual([KEY]);
    expect(bucket.heads).toEqual([]);
  });
});
