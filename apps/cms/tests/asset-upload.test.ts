import { CmsApiHttpError, type CmsErrorCode } from "@cms/api-contract/schemas";
import { describe, expect, it } from "vite-plus/test";
import { createAssetUploader, type AssetUploadDeps } from "@/server/r2/asset-upload";
import type { IndexedAsset } from "@/server/r2/asset-index";
import {
  FakeAssetBucket,
  fakeReserve,
  streamOfBytes,
  webpBytes,
  type FakeReserve,
} from "./fake-asset-bucket";
import { sha256Hex } from "./test-utils";

const NOW = 1_700_000_000_000;
const ARTICLE_ID = "blog/my-post.md";
const SLUG = "my-post";
const SUFFIX = "0123abcd";
const EXPECTED_KEY = `assets/${SLUG}-${NOW}-${SUFFIX}.webp`;
const BODY = webpBytes("one");

const FRONTMATTER: Record<string, string> = {
  [ARTICLE_ID]: `title: My Post\nslug: ${SLUG}\n`,
  "blog/no-slug.md": "title: No Slug\n",
  "blog/bad-slug.md": "title: Bad\nslug: Bad_Slug!\n",
};

function setup(overrides: Partial<AssetUploadDeps> & { reserve?: FakeReserve } = {}) {
  const bucket = overrides.bucket ?? new FakeAssetBucket();
  const reserve = overrides.reserve ?? fakeReserve();
  const upload = createAssetUploader({
    bucket,
    reserveR2Write: reserve.reserveR2Write,
    releaseReservedBytes: reserve.releaseReservedBytes,
    loadArticleFrontmatterRaw: async (id) => FRONTMATTER[id] ?? null,
    now: () => NOW,
    randomSuffix: () => SUFFIX,
    ...overrides,
  });
  return { bucket: bucket as FakeAssetBucket, reserve, upload };
}

function mutableSetup() {
  const articles = new Map<string, string>([[ARTICLE_ID, `title: My Post\nslug: ${SLUG}\n`]]);
  const state = { loads: 0 };
  const bucket = new FakeAssetBucket();
  const reserve = fakeReserve();
  const upload = createAssetUploader({
    bucket,
    reserveR2Write: reserve.reserveR2Write,
    releaseReservedBytes: reserve.releaseReservedBytes,
    loadArticleFrontmatterRaw: async (id) => {
      state.loads += 1;
      return articles.get(id) ?? null;
    },
    now: () => NOW,
    randomSuffix: () => SUFFIX,
  });
  return { articles, state, bucket, reserve, upload };
}

function input(overrides: Partial<Parameters<ReturnType<typeof setup>["upload"]>[0]> = {}) {
  return {
    articleId: ARTICLE_ID,
    contentType: "image/webp",
    idempotencyKey: "upload-1",
    body: BODY,
    ...overrides,
  };
}

async function errorOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  try {
    await promise;
  } catch (error) {
    return error as CmsApiHttpError;
  }
  throw new Error("Expected the upload to fail.");
}

function expectError(error: CmsApiHttpError, status: number, code: CmsErrorCode): void {
  expect(error.status).toBe(status);
  expect(error.code).toBe(code);
}

describe("uploading one WebP image to the private bucket (ADR-068)", () => {
  it("stores the record and the body, names the key from the frontmatter slug, and reserves both writes", async () => {
    const { bucket, reserve, upload } = setup();

    const result = await upload(input());

    expect(result).toEqual({ key: EXPECTED_KEY, created: true });
    expect(result.key).toMatch(/^assets\/[a-z0-9]+(?:-[a-z0-9]+)*-\d+-[0-9a-f]{8}\.webp$/);

    const recordKey = [...bucket.objects.keys()].find((k) => k.startsWith("idempotency/assets/"));
    expect(recordKey).toMatch(/^idempotency\/assets\/[0-9a-f]{64}\.json$/);
    const recordText = bucket.bodyText(recordKey ?? "");
    const record = JSON.parse(recordText ?? "{}") as { inputSha256: string; assetKey: string };
    expect(record.assetKey).toBe(EXPECTED_KEY);
    expect(record.inputSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(record).sort()).toEqual(["assetKey", "inputSha256"]);

    // The stored body carries the hash a retry needs to recognise its own write.
    expect(bucket.customMetadataOf(EXPECTED_KEY)).toEqual({
      sha256: await sha256Hex(BODY),
    });
    expect(bucket.objects.get(EXPECTED_KEY)?.body).toEqual(BODY);

    // The record is written first, so a lost body write can be completed by a retry.
    expect(bucket.puts.map((put) => put.key)).toEqual([recordKey, EXPECTED_KEY]);
    expect(bucket.puts.every((put) => put.options.onlyIf.etagDoesNotMatch === "*")).toBe(true);

    const recordBytes = new TextEncoder().encode(recordText).byteLength;
    expect(reserve.calls).toEqual([{ bytes: BODY.byteLength + recordBytes, classAOperations: 2 }]);
  });

  it("gives two uploads in the same millisecond different keys when their idempotency keys differ", async () => {
    const suffixes = ["aaaa0001", "bbbb0002"];
    let next = 0;
    const { bucket, upload } = setup({
      randomSuffix: () => suffixes[next++] ?? "cccc0003",
    });

    const [first, second] = await Promise.all([
      upload(input({ body: webpBytes("one"), idempotencyKey: "parallel-1" })),
      upload(input({ body: webpBytes("two"), idempotencyKey: "parallel-2" })),
    ]);

    expect(first.created).toBe(true);
    expect(second.created).toBe(true);
    expect(first.key).not.toBe(second.key);
    expect(new Set([first.key, second.key])).toEqual(
      new Set([`assets/${SLUG}-${NOW}-aaaa0001.webp`, `assets/${SLUG}-${NOW}-bbbb0002.webp`]),
    );
    expect(bucket.objects.has(first.key)).toBe(true);
    expect(bucket.objects.has(second.key)).toBe(true);
  });

  it("replaying the same key and input stores nothing and reserves nothing", async () => {
    const { bucket, reserve, upload } = setup();
    const first = await upload(input());
    bucket.puts.length = 0;
    reserve.calls.length = 0;

    const replay = await upload(input());

    expect(replay).toEqual({ key: first.key, created: false });
    expect(reserve.calls).toEqual([]);
    expect(bucket.puts).toEqual([]);
  });

  it("returns the recorded result on a replay even after the article is deleted, without reading it", async () => {
    const { articles, state, bucket, reserve, upload } = mutableSetup();
    const first = await upload(input());
    const loadsAfterFirst = state.loads;
    articles.delete(ARTICLE_ID);
    bucket.puts.length = 0;
    reserve.calls.length = 0;

    const replay = await upload(input());

    expect(replay).toEqual({ key: first.key, created: false });
    expect(state.loads).toBe(loadsAfterFirst);
    expect(reserve.calls).toEqual([]);
    expect(bucket.puts).toEqual([]);
  });

  it("returns the recorded result on a replay even after the slug is removed or made unusable", async () => {
    const { articles, upload } = mutableSetup();
    const first = await upload(input());

    articles.set(ARTICLE_ID, "title: My Post\n");
    expect(await upload(input())).toEqual({ key: first.key, created: false });

    articles.set(ARTICLE_ID, "title: My Post\nslug: Bad_Slug!\n");
    expect(await upload(input())).toEqual({ key: first.key, created: false });
  });

  it("answers 409 rather than 404 when a recorded key is reused with a different input after the article is gone", async () => {
    const { articles, upload } = mutableSetup();
    await upload(input());
    articles.delete(ARTICLE_ID);

    const error = await errorOf(upload(input({ body: webpBytes("two") })));

    expectError(error, 409, "ASSET_CONFLICT");
  });

  it("completes a record-only upload by reserving the body alone and keeping the key", async () => {
    const { bucket, reserve, upload } = setup();
    const first = await upload(input());
    // The first attempt died between the record and the body.
    bucket.objects.delete(first.key);
    bucket.puts.length = 0;
    reserve.calls.length = 0;

    const retry = await upload(input());

    expect(retry).toEqual({ key: first.key, created: false });
    expect(reserve.calls).toEqual([{ bytes: BODY.byteLength, classAOperations: 1 }]);
    expect(bucket.puts.map((put) => put.key)).toEqual([first.key]);
    expect(bucket.objects.get(first.key)?.body).toEqual(BODY);
  });

  it("refuses the same key with a different input and stores nothing", async () => {
    const { bucket, reserve, upload } = setup();
    await upload(input());
    bucket.puts.length = 0;
    reserve.calls.length = 0;

    const error = await errorOf(upload(input({ body: webpBytes("two") })));

    expectError(error, 409, "ASSET_CONFLICT");
    expect(reserve.calls).toEqual([]);
    expect(bucket.puts).toEqual([]);
  });

  it("refuses to overwrite a body that already holds the generated key", async () => {
    const { bucket, reserve, upload } = setup();
    const existing = webpBytes("someone elses image");
    bucket.seed(EXPECTED_KEY, existing, { sha256: await sha256Hex(existing) });

    const error = await errorOf(upload(input()));

    expectError(error, 409, "ASSET_CONFLICT");
    expect(bucket.objects.get(EXPECTED_KEY)?.body).toEqual(existing);
    // The reservation was made and kept, but no further write followed the lost one.
    expect(reserve.calls).toHaveLength(1);
    expect(bucket.puts.map((put) => put.key)).toEqual([
      expect.stringMatching(/^idempotency\/assets\//),
      EXPECTED_KEY,
    ]);
  });

  it("refuses a retry whose stored body does not match the input hash", async () => {
    const { bucket, reserve, upload } = setup();
    const first = await upload(input());
    const other = webpBytes("tampered");
    bucket.seed(first.key, other, { sha256: await sha256Hex(other) });
    bucket.puts.length = 0;
    reserve.calls.length = 0;

    const error = await errorOf(upload(input()));

    expectError(error, 409, "ASSET_CONFLICT");
    expect(reserve.calls).toEqual([]);
    expect(bucket.puts).toEqual([]);
    expect(bucket.objects.get(first.key)?.body).toEqual(other);
  });

  it("stops at the record when a parallel upload with the same key wins the race", async () => {
    const { bucket, reserve, upload } = setup();
    bucket.onGetMiss = (key) => {
      if (key.startsWith("idempotency/assets/")) {
        bucket.seed(key, JSON.stringify({ inputSha256: "0".repeat(64), assetKey: EXPECTED_KEY }));
      }
    };

    const error = await errorOf(upload(input()));

    expectError(error, 409, "ASSET_CONFLICT");
    expect(reserve.calls).toHaveLength(1);
    // This attempt stored nothing, so its reserved bytes are given back (ADR-096).
    expect(reserve.released).toEqual([1]);
    expect(bucket.puts).toHaveLength(1);
    expect(bucket.puts[0]?.key).toMatch(/^idempotency\/assets\//);
    expect(bucket.objects.has(EXPECTED_KEY)).toBe(false);
  });

  it("stores nothing and answers 503 when the reservation is refused", async () => {
    const reserve = fakeReserve({ ok: false, reason: "storage-limit" });
    const { bucket, upload } = setup({ reserve });

    const error = await errorOf(upload(input()));

    expectError(error, 503, "ASSET_STORAGE_UNAVAILABLE");
    expect(error.details).toEqual({ reason: "storage-limit" });
    expect(bucket.objects.size).toBe(0);
    expect(bucket.puts).toEqual([]);
  });

  it("stores nothing and answers 503 when the reservation itself fails", async () => {
    const reserve = fakeReserve(new Error("ledger unreadable"));
    const { bucket, upload } = setup({ reserve });

    const error = await errorOf(upload(input()));

    expectError(error, 503, "ASSET_STORAGE_UNAVAILABLE");
    expect(error.details).toEqual({ reason: "usage-unavailable" });
    expect(bucket.objects.size).toBe(0);
    expect(bucket.puts).toEqual([]);
  });

  it("answers 503 and reserves nothing when the bucket binding is not configured", async () => {
    const reserve = fakeReserve();
    const upload = createAssetUploader({
      reserveR2Write: reserve.reserveR2Write,
      loadArticleFrontmatterRaw: async () => FRONTMATTER[ARTICLE_ID] ?? null,
      now: () => NOW,
    });

    const error = await errorOf(upload(input()));

    expectError(error, 503, "ASSET_STORAGE_UNAVAILABLE");
    expect(reserve.calls).toEqual([]);
  });

  it.each([
    ["a non-WebP content type", { contentType: "image/png" }, 415, "UNSUPPORTED_MEDIA_TYPE"],
    ["a missing content type", { contentType: null }, 415, "UNSUPPORTED_MEDIA_TYPE"],
    [
      "bytes without the WebP signature",
      { body: new TextEncoder().encode("RIFF----JUNKpayload") },
      415,
      "UNSUPPORTED_MEDIA_TYPE",
    ],
    ["an empty body", { body: new Uint8Array() }, 400, "VALIDATION_ERROR"],
    ["a missing idempotency key", { idempotencyKey: null }, 400, "VALIDATION_ERROR"],
    ["an idempotency key with spaces", { idempotencyKey: "not a key" }, 400, "VALIDATION_ERROR"],
    ["an overlong idempotency key", { idempotencyKey: "k".repeat(129) }, 400, "VALIDATION_ERROR"],
    ["an article without a slug", { articleId: "blog/no-slug.md" }, 422, "INVALID_FRONTMATTER"],
    [
      "an article with an unusable slug",
      { articleId: "blog/bad-slug.md" },
      422,
      "INVALID_FRONTMATTER",
    ],
    ["a missing article", { articleId: "blog/missing.md" }, 404, "NOT_FOUND"],
  ] as const)(
    "rejects %s before reserving or writing anything",
    async (_label, patch, status, code) => {
      const { bucket, reserve, upload } = setup();

      const error = await errorOf(upload(input(patch)));

      expectError(error, status, code);
      expect(reserve.calls).toEqual([]);
      expect(bucket.puts).toEqual([]);
      expect(bucket.objects.size).toBe(0);
    },
  );

  it("records the stored body in the asset index on a new upload (ADR-072)", async () => {
    const recorded: IndexedAsset[] = [];
    const { upload } = setup({
      recordAsset: async (entry) => {
        recorded.push(entry);
      },
    });

    const result = await upload(input());

    expect(result).toEqual({ key: EXPECTED_KEY, created: true });
    expect(recorded).toEqual([
      {
        key: EXPECTED_KEY,
        scope: "draft",
        size: BODY.byteLength,
        contentType: "image/webp",
        uploadedAt: NOW,
      },
    ]);
  });

  it("records the body when a retry completes a record-only upload (ADR-072)", async () => {
    const recorded: IndexedAsset[] = [];
    const { bucket, upload } = setup({
      recordAsset: async (entry) => {
        recorded.push(entry);
      },
    });
    const first = await upload(input());
    bucket.objects.delete(first.key);
    recorded.length = 0;

    const retry = await upload(input());

    expect(retry).toEqual({ key: first.key, created: false });
    expect(recorded.map((entry) => entry.key)).toEqual([first.key]);
  });

  it("still succeeds when indexing the stored body fails, because rebuild can recover it (ADR-072)", async () => {
    const { bucket, upload } = setup({
      recordAsset: async () => {
        throw new Error("index unavailable");
      },
    });
    const originalError = console.error;
    console.error = () => {};
    try {
      const result = await upload(input());
      expect(result).toEqual({ key: EXPECTED_KEY, created: true });
      expect(bucket.objects.get(EXPECTED_KEY)?.body).toEqual(BODY);
    } finally {
      console.error = originalError;
    }
  });

  it("rejects a body larger than the limit with 413 and writes nothing", async () => {
    const { bucket, reserve, upload } = setup();
    const big = new Uint8Array(10_000_001);
    big.set(webpBytes(""));

    const error = await errorOf(upload(input({ body: big })));

    expectError(error, 413, "PAYLOAD_TOO_LARGE");
    expect(reserve.calls).toEqual([]);
    expect(bucket.puts).toEqual([]);
    expect(bucket.objects.size).toBe(0);
  });
});

// A video is streamed to R2 with the browser's declared SHA-256, which R2
// checks itself; the Worker never buffers the body (ADR-080).
const VIDEO_BODY = new TextEncoder().encode("fake-mp4-bytes-for-streaming");
const VIDEO_KEY = `assets/${SLUG}-${NOW}-${SUFFIX}.mp4`;

async function videoInput(
  overrides: Partial<Parameters<ReturnType<typeof setup>["upload"]>[0]> = {},
  sha256?: string,
) {
  return {
    articleId: ARTICLE_ID,
    contentType: "video/mp4",
    idempotencyKey: "video-1",
    stream: streamOfBytes(VIDEO_BODY),
    contentLength: VIDEO_BODY.byteLength,
    contentSha256: sha256 ?? (await sha256Hex(VIDEO_BODY)),
    ...overrides,
  };
}

describe("uploading one MP4 video as a stream (ADR-080)", () => {
  it("streams the body to R2 under an .mp4 key with the declared sha256 passed to put", async () => {
    const recorded: IndexedAsset[] = [];
    const { bucket, reserve, upload } = setup({
      recordAsset: async (entry) => {
        recorded.push(entry);
      },
    });
    const declared = await sha256Hex(VIDEO_BODY);

    const result = await upload(await videoInput({}, declared));

    expect(result).toEqual({ key: VIDEO_KEY, created: true });
    expect(bucket.objects.get(VIDEO_KEY)?.body).toEqual(VIDEO_BODY);
    expect(bucket.objects.get(VIDEO_KEY)?.contentType).toBe("video/mp4");
    expect(bucket.customMetadataOf(VIDEO_KEY)).toEqual({ sha256: declared });

    const bodyPut = bucket.puts.find((put) => put.key === VIDEO_KEY);
    expect(bodyPut?.options.sha256).toBe(declared);
    expect(bodyPut?.options.httpMetadata?.contentType).toBe("video/mp4");
    expect(bodyPut?.value).toBeInstanceOf(ReadableStream);

    const recordKey = [...bucket.objects.keys()].find((k) => k.startsWith("idempotency/assets/"));
    const record = JSON.parse(bucket.bodyText(recordKey ?? "") ?? "{}") as {
      inputSha256: string;
      assetKey: string;
    };
    expect(record.assetKey).toBe(VIDEO_KEY);
    expect(record.inputSha256).toMatch(/^[0-9a-f]{64}$/);

    const recordBytes = new TextEncoder().encode(bucket.bodyText(recordKey ?? "")).byteLength;
    expect(reserve.calls).toEqual([
      { bytes: VIDEO_BODY.byteLength + recordBytes, classAOperations: 2 },
    ]);
    expect(recorded).toEqual([
      {
        key: VIDEO_KEY,
        scope: "draft",
        size: VIDEO_BODY.byteLength,
        contentType: "video/mp4",
        uploadedAt: NOW,
      },
    ]);
  });

  it("replaying the same key and declared hash returns the same .mp4 key without writing", async () => {
    const { bucket, reserve, upload } = setup();
    const first = await upload(await videoInput());
    bucket.puts.length = 0;
    reserve.calls.length = 0;

    const replay = await upload(await videoInput());

    expect(replay).toEqual({ key: first.key, created: false });
    expect(reserve.calls).toEqual([]);
    expect(bucket.puts).toEqual([]);
  });

  it("completes a record-only video upload by streaming the body alone under the same key", async () => {
    const { bucket, reserve, upload } = setup();
    const first = await upload(await videoInput());
    bucket.objects.delete(first.key);
    bucket.puts.length = 0;
    reserve.calls.length = 0;

    const retry = await upload(await videoInput());

    expect(retry).toEqual({ key: first.key, created: false });
    expect(reserve.calls).toEqual([{ bytes: VIDEO_BODY.byteLength, classAOperations: 1 }]);
    expect(bucket.puts.map((put) => put.key)).toEqual([first.key]);
    expect(bucket.objects.get(first.key)?.body).toEqual(VIDEO_BODY);
  });

  it("fails and leaves no idempotency record when R2 rejects the declared hash", async () => {
    const { bucket, reserve, upload } = setup();
    const wrongSha = await sha256Hex(new TextEncoder().encode("a different video"));

    const error = await errorOf(upload(await videoInput({}, wrongSha)));

    expectError(error, 400, "VALIDATION_ERROR");
    expect(reserve.calls).toHaveLength(1);
    // R2 stored nothing for this attempt, so its reserved bytes are given back (ADR-096).
    expect(reserve.released).toEqual([1]);
    expect(bucket.objects.has(VIDEO_KEY)).toBe(false);
    expect([...bucket.objects.keys()].filter((k) => k.startsWith("idempotency/assets/"))).toEqual(
      [],
    );
    const recordKey = bucket.puts[0]?.key ?? "";
    expect(bucket.deletes).toEqual([recordKey]);
  });

  it("gives back the retry's reserved bytes when R2 rejects the declared hash on a record-only retry (ADR-096)", async () => {
    const bucket = new FakeAssetBucket();
    const workingPut = bucket.put.bind(bucket);
    // The first attempt declares a hash that does not match the body, but the
    // body write fails with a storage error before R2 can judge the hash, so
    // only the idempotency record survives into the retry.
    bucket.put = async (key, value, options) => {
      if (key === VIDEO_KEY) {
        throw new Error("storage backend exploded");
      }
      return workingPut(key, value, options);
    };
    const { reserve, upload } = setup({ bucket });
    const wrongSha = await sha256Hex(new TextEncoder().encode("a different video"));

    let firstError: unknown;
    try {
      await upload(await videoInput({}, wrongSha));
    } catch (error) {
      firstError = error;
    }
    expect((firstError as Error).message).toBe("storage backend exploded");
    expect(reserve.released).toEqual([]);
    const recordKey = bucket.puts[0]?.key ?? "";
    expect(bucket.objects.has(recordKey)).toBe(true);
    expect(bucket.objects.has(VIDEO_KEY)).toBe(false);

    bucket.put = workingPut;
    bucket.puts.length = 0;
    bucket.deletes.length = 0;
    reserve.calls.length = 0;

    const error = await errorOf(upload(await videoInput({}, wrongSha)));

    expectError(error, 400, "VALIDATION_ERROR");
    expect(reserve.calls).toEqual([{ bytes: VIDEO_BODY.byteLength, classAOperations: 1 }]);
    // The first attempt reserved id 1 and was not released; id 2 is this retry's.
    expect(reserve.released).toEqual([2]);
    // Unlike a new upload, the pre-existing record is not deleted (ADR-080).
    expect(bucket.objects.has(recordKey)).toBe(true);
    expect(bucket.deletes).toEqual([]);
    expect(bucket.objects.has(VIDEO_KEY)).toBe(false);
  });

  it("still answers the hash mismatch when giving the reserved bytes back fails (ADR-096)", async () => {
    const reserve = fakeReserve({ ok: true, reservationId: 1 }, new Error("release unreadable"));
    const { bucket, upload } = setup({ reserve });
    const wrongSha = await sha256Hex(new TextEncoder().encode("a different video"));

    const originalError = console.error;
    console.error = () => {};
    let error: CmsApiHttpError;
    try {
      error = await errorOf(upload(await videoInput({}, wrongSha)));
    } finally {
      console.error = originalError;
    }

    // The caller's wrong declaration is the failure to report; a failed
    // release only leaves the bytes reserved until expiry.
    expectError(error, 400, "VALIDATION_ERROR");
    expect(reserve.released).toEqual([1]);
    const recordKey = bucket.puts[0]?.key ?? "";
    expect(bucket.deletes).toEqual([recordKey]);
  });

  it("propagates a storage failure untouched and keeps the record for a completing retry", async () => {
    const bucket = new FakeAssetBucket();
    const workingPut = bucket.put.bind(bucket);
    bucket.put = async (key, value, options) => {
      if (key === VIDEO_KEY) {
        throw new Error("storage backend exploded");
      }
      return workingPut(key, value, options);
    };
    const { reserve, upload } = setup({ bucket });

    let caught: unknown;
    try {
      await upload(await videoInput());
    } catch (error) {
      caught = error;
    }

    // Not the caller's mistake: the original exception surfaces as-is,
    // never as a 400 about the declared hash (ADR-080). The body write may
    // still have reached R2, so the reservation is not given back (ADR-096).
    expect(reserve.released).toEqual([]);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(CmsApiHttpError);
    expect((caught as Error).message).toBe("storage backend exploded");

    // The record this call wrote stays, so the same operation can retry
    // and complete the body under the recorded key.
    const recordKey = bucket.puts[0]?.key ?? "";
    expect(bucket.objects.has(recordKey)).toBe(true);
    expect(bucket.objects.has(VIDEO_KEY)).toBe(false);
    expect(bucket.deletes).toEqual([]);

    bucket.put = workingPut;
    const retry = await upload(await videoInput());
    expect(retry).toEqual({ key: VIDEO_KEY, created: false });
    expect(bucket.objects.get(VIDEO_KEY)?.body).toEqual(VIDEO_BODY);
  });

  it("propagates an error that quotes the mismatch wording without code 10037, keeping the record", async () => {
    const bucket = new FakeAssetBucket();
    const workingPut = bucket.put.bind(bucket);
    const quoted = new Error(
      "proxy failure: SHA-256 checksum you specified did not match what we received (upstream said so)",
    );
    bucket.put = async (key, value, options) => {
      if (key === VIDEO_KEY) {
        throw quoted;
      }
      return workingPut(key, value, options);
    };
    const { reserve, upload } = setup({ bucket });

    let caught: unknown;
    try {
      await upload(await videoInput());
    } catch (error) {
      caught = error;
    }

    // The wording alone is not R2's verdict: without error code 10037 the
    // original exception surfaces untouched and no 400 is invented, and the
    // reservation stays because the write may have reached R2 (ADR-096).
    expect(reserve.released).toEqual([]);
    expect(caught).toBe(quoted);
    expect(caught).not.toBeInstanceOf(CmsApiHttpError);

    const recordKey = bucket.puts[0]?.key ?? "";
    expect(bucket.objects.has(recordKey)).toBe(true);
    expect(bucket.objects.has(VIDEO_KEY)).toBe(false);
    expect(bucket.deletes).toEqual([]);

    bucket.put = workingPut;
    const retry = await upload(await videoInput());
    expect(retry).toEqual({ key: VIDEO_KEY, created: false });
    expect(bucket.objects.get(VIDEO_KEY)?.body).toEqual(VIDEO_BODY);
  });

  it("rejects an over-limit declared length with 413 before reserving or writing", async () => {
    const { bucket, reserve, upload } = setup();

    const error = await errorOf(
      upload(
        await videoInput({
          contentLength: 95_000_001,
          stream: streamOfBytes(VIDEO_BODY),
        }),
      ),
    );

    expectError(error, 413, "PAYLOAD_TOO_LARGE");
    expect(reserve.calls).toEqual([]);
    expect(bucket.puts).toEqual([]);
    expect(bucket.objects.size).toBe(0);
  });

  it.each([
    ["a missing Content-Length", { contentLength: null }],
    ["a zero Content-Length", { contentLength: 0 }],
    ["a missing sha256 header value", { contentSha256: null }],
    ["a malformed sha256", { contentSha256: "not-hex" }],
    ["a short sha256", { contentSha256: "abcd" }],
    ["an uppercase-free but non-hex sha256", { contentSha256: "g".repeat(64) }],
  ] as const)(
    "rejects a video with %s before reserving or writing anything",
    async (_label, patch) => {
      const { bucket, reserve, upload } = setup();

      const error = await errorOf(upload(await videoInput(patch)));

      expectError(error, 400, "VALIDATION_ERROR");
      expect(reserve.calls).toEqual([]);
      expect(bucket.puts).toEqual([]);
      expect(bucket.objects.size).toBe(0);
    },
  );

  it("stores nothing and answers 503 when the video reservation is refused", async () => {
    const reserve = fakeReserve({ ok: false, reason: "storage-limit" });
    const { bucket, upload } = setup({ reserve });

    const error = await errorOf(upload(await videoInput()));

    expectError(error, 503, "ASSET_STORAGE_UNAVAILABLE");
    expect(error.details).toEqual({ reason: "storage-limit" });
    expect(bucket.objects.size).toBe(0);
    expect(bucket.puts).toEqual([]);
  });

  it("accepts an uppercase declared hash by normalising it to lowercase", async () => {
    const { bucket, upload } = setup();
    const declared = (await sha256Hex(VIDEO_BODY)).toUpperCase();

    const result = await upload(await videoInput({}, declared));

    expect(result).toEqual({ key: VIDEO_KEY, created: true });
    expect(bucket.puts.find((put) => put.key === VIDEO_KEY)?.options.sha256).toBe(
      declared.toLowerCase(),
    );
  });
});
