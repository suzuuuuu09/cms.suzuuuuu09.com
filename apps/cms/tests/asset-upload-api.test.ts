import { MAX_ASSET_UPLOAD_BYTES } from "@cms/api-contract/assets";
import { CMS_CONTENT_SHA256_HEADER } from "@cms/api-contract/schemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { createCmsServerApi } from "../src/server/api-app";
import { createMockArticleHandlers } from "../src/server/mock/article-store";
import { FakeAssetBucket, fakeReserve, webpBytes, type FakeReserve } from "./fake-asset-bucket";
import {
  TEST_CLI_AUD,
  TEST_CLI_HOST,
  TEST_WEB_AUD,
  TEST_WEB_HOST,
  TEST_WEB_ORIGIN,
  useTestAuth,
} from "./test-auth";
import { sha256Hex } from "./test-utils";

// The reservation binding exists only inside a Worker (ADR-067); these tests
// inject their own reservation through the mock store instead of using it.
vi.mock("../durable-objects/write-coordinator", () => ({
  reserveR2Write: async () => ({ ok: true as const, reservationId: 1 }),
}));

// The mock draft's frontmatter slug (apps/cms/src/server/mock/article-store.ts).
const ARTICLE_ID = "blog/phase0-hello-world.md";
const NOW = 1_700_000_000_000;
const EXPECTED_KEY = `assets/phase0-hello-world-${NOW}-0123abcd.webp`;
const BODY = webpBytes("image");

const testAuth = useTestAuth();

const VIDEO_BODY = new TextEncoder().encode("fake-mp4-over-http");
const VIDEO_KEY = `assets/phase0-hello-world-${NOW}-0123abcd.mp4`;

function createApp(bucket?: FakeAssetBucket, reserve?: FakeReserve) {
  return createCmsServerApi({
    resolveConfig: () => testAuth.authConfig,
    handlers: createMockArticleHandlers({
      assetUpload: {
        bucket,
        reserveR2Write: (reserve ?? fakeReserve()).reserveR2Write,
        now: () => NOW,
        randomSuffix: () => "0123abcd",
      },
    }),
  });
}

async function webUpload(
  app: ReturnType<typeof createApp>,
  token: string,
  overrides: {
    articleId?: string;
    body?: Uint8Array<ArrayBuffer>;
    contentType?: string;
    contentLength?: string;
    idempotencyKey?: string;
    origin?: string | null;
  } = {},
) {
  const headers: Record<string, string> = {
    cookie: `CF_Authorization=${token}`,
    "content-type": overrides.contentType ?? "image/webp",
    "sec-fetch-site": "same-origin",
  };
  if (overrides.contentLength !== undefined) {
    headers["content-length"] = overrides.contentLength;
  }
  const origin = overrides.origin === undefined ? TEST_WEB_ORIGIN : overrides.origin;
  if (origin !== null) {
    headers.origin = origin;
  }
  if (overrides.idempotencyKey !== null) {
    headers["idempotency-key"] = overrides.idempotencyKey ?? "upload-1";
  }
  return app.request(
    `https://${TEST_WEB_HOST}/api/assets?articleId=${encodeURIComponent(overrides.articleId ?? ARTICLE_ID)}`,
    { method: "POST", headers, body: overrides.body ?? BODY },
  );
}

describe("POST /api/assets over HTTP (ADR-068)", () => {
  it("uploads for the web actor and answers the replay with the same key", async () => {
    const bucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const app = createApp(bucket, reserve);
    const token = await testAuth.signAccessJwt(TEST_WEB_AUD);

    const created = await webUpload(app, token);
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ data: { key: EXPECTED_KEY } });
    expect(bucket.objects.has(EXPECTED_KEY)).toBe(true);
    expect(reserve.calls).toHaveLength(1);

    const replay = await webUpload(app, token);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ data: { key: EXPECTED_KEY } });
    expect(reserve.calls).toHaveLength(1);
  });

  it("uploads for the CLI actor, which the CLI upload permission covers", async () => {
    const bucket = new FakeAssetBucket();
    const app = createApp(bucket);
    const token = await testAuth.signAccessJwt(TEST_CLI_AUD);

    const res = await app.request(
      `https://${TEST_CLI_HOST}/api/assets?articleId=${encodeURIComponent(ARTICLE_ID)}`,
      {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": token,
          "content-type": "image/webp",
          "idempotency-key": "cli-upload-1",
        },
        body: BODY,
      },
    );

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ data: { key: EXPECTED_KEY } });
    expect(bucket.objects.has(EXPECTED_KEY)).toBe(true);
  });

  it("rejects an unauthenticated upload and a web upload without its Origin", async () => {
    const bucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const app = createApp(bucket, reserve);
    const token = await testAuth.signAccessJwt(TEST_WEB_AUD);

    const anonymous = await app.request(
      `https://${TEST_WEB_HOST}/api/assets?articleId=${encodeURIComponent(ARTICLE_ID)}`,
      {
        method: "POST",
        headers: { "content-type": "image/webp", "idempotency-key": "upload-1" },
        body: BODY,
      },
    );
    expect(anonymous.status).toBe(401);

    const noOrigin = await webUpload(app, token, { origin: null });
    expect(noOrigin.status).toBe(403);
    expect(((await noOrigin.json()) as { error: { code: string } }).error.code).toBe(
      "ORIGIN_MISMATCH",
    );
    expect(reserve.calls).toEqual([]);
    expect(bucket.objects.size).toBe(0);
  });

  it("answers 503 when no bucket is configured, and stores nothing", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const token = await testAuth.signAccessJwt(TEST_CLI_AUD);

    const res = await app.request(
      `https://${TEST_CLI_HOST}/api/assets?articleId=${encodeURIComponent(ARTICLE_ID)}`,
      {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": token,
          "content-type": "image/webp",
          "idempotency-key": "upload-1",
        },
        body: BODY,
      },
    );

    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "ASSET_STORAGE_UNAVAILABLE",
    );
  });

  it("rejects a non-WebP body and an unsafe article ID before storing anything", async () => {
    const bucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const app = createApp(bucket, reserve);
    const token = await testAuth.signAccessJwt(TEST_WEB_AUD);

    const wrongType = await webUpload(app, token, { contentType: "image/png" });
    expect(wrongType.status).toBe(415);

    const unsafeId = await webUpload(app, token, { articleId: "../secret.md" });
    expect(unsafeId.status).toBe(400);
    expect(((await unsafeId.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_ARTICLE_ID",
    );

    expect(reserve.calls).toEqual([]);
    expect(bucket.objects.size).toBe(0);
  });

  it("rejects an image whose declared Content-Length exceeds the limit with 413 before the store is called", async () => {
    const bucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const app = createApp(bucket, reserve);
    const token = await testAuth.signAccessJwt(TEST_WEB_AUD);

    // The body itself is small; only the declaration is over the limit, so a
    // 413 here can only come from rejecting on Content-Length before reading.
    const res = await webUpload(app, token, {
      contentLength: String(MAX_ASSET_UPLOAD_BYTES + 1),
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "The uploaded image is too large.",
        hint: `Send an image of at most ${MAX_ASSET_UPLOAD_BYTES} bytes.`,
      },
    });
    expect(reserve.calls).toEqual([]);
    expect(bucket.objects.size).toBe(0);
  });

  it("rejects a streamed image one byte over the limit with 413 and stops reading", async () => {
    const bucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const app = createApp(bucket, reserve);
    const token = await testAuth.signAccessJwt(TEST_WEB_AUD);

    let pulls = 0;
    const chunk = new Uint8Array(1_000_000);
    // Never closes: if the server kept reading, this request would never
    // answer, so finishing at all proves it stopped at the limit. The pull
    // count only bounds how far past the 11th chunk (the one that takes the
    // running total over 10 MB) the transport read ahead before the stop.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        // Ten 1 MB chunks reach the limit exactly; the next byte is over it.
        controller.enqueue(pulls === 11 ? new Uint8Array(1) : chunk);
      },
    });
    const init: RequestInit & { duplex?: string } = {
      method: "POST",
      headers: {
        cookie: `CF_Authorization=${token}`,
        "content-type": "image/webp",
        "sec-fetch-site": "same-origin",
        origin: TEST_WEB_ORIGIN,
        "idempotency-key": "streamed-too-large-1",
      },
      body,
      duplex: "half",
    };
    // No Content-Length is declared for a streamed body, so the limit can
    // only be enforced by counting bytes while reading.
    const res = await app.request(
      new Request(
        `https://${TEST_WEB_HOST}/api/assets?articleId=${encodeURIComponent(ARTICLE_ID)}`,
        init,
      ),
    );

    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "PAYLOAD_TOO_LARGE",
    );
    expect(pulls).toBeLessThanOrEqual(20);
    expect(reserve.calls).toEqual([]);
    expect(bucket.objects.size).toBe(0);
  });

  it("accepts an image of exactly the limit and stores it whole", async () => {
    const bucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const app = createApp(bucket, reserve);
    const token = await testAuth.signAccessJwt(TEST_WEB_AUD);

    const exact = new Uint8Array(MAX_ASSET_UPLOAD_BYTES);
    exact.set(webpBytes(""));
    const res = await webUpload(app, token, { body: exact, idempotencyKey: "exact-limit-1" });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ data: { key: EXPECTED_KEY } });
    const stored = bucket.objects.get(EXPECTED_KEY)?.body;
    expect(stored).toBeInstanceOf(Uint8Array);
    expect((stored as Uint8Array).byteLength).toBe(MAX_ASSET_UPLOAD_BYTES);
    expect(reserve.calls).toHaveLength(1);
  });

  async function videoUpload(
    app: ReturnType<typeof createApp>,
    token: string,
    overrides: { sha256?: string | null; idempotencyKey?: string } = {},
  ) {
    const headers: Record<string, string> = {
      cookie: `CF_Authorization=${token}`,
      "content-type": "video/mp4",
      // A browser's XHR sends this automatically for a Blob body; the test
      // transport does not, and the server requires the declared length.
      "content-length": String(VIDEO_BODY.byteLength),
      "sec-fetch-site": "same-origin",
      origin: TEST_WEB_ORIGIN,
      "idempotency-key": overrides.idempotencyKey ?? "video-upload-1",
    };
    if (overrides.sha256 !== null) {
      headers[CMS_CONTENT_SHA256_HEADER] = overrides.sha256 ?? (await sha256Hex(VIDEO_BODY));
    }
    return app.request(
      `https://${TEST_WEB_HOST}/api/assets?articleId=${encodeURIComponent(ARTICLE_ID)}`,
      { method: "POST", headers, body: VIDEO_BODY },
    );
  }

  it("accepts a streamed MP4 with its declared hash, stores .mp4, and replays the same key (ADR-080)", async () => {
    const bucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const app = createApp(bucket, reserve);
    const token = await testAuth.signAccessJwt(TEST_WEB_AUD);
    const declared = await sha256Hex(VIDEO_BODY);

    const created = await videoUpload(app, token);
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ data: { key: VIDEO_KEY } });
    expect(bucket.objects.get(VIDEO_KEY)?.body).toEqual(VIDEO_BODY);
    expect(bucket.objects.get(VIDEO_KEY)?.contentType).toBe("video/mp4");
    expect(bucket.puts.find((put) => put.key === VIDEO_KEY)?.options.sha256).toBe(declared);
    expect(reserve.calls).toHaveLength(1);

    const replay = await videoUpload(app, token);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ data: { key: VIDEO_KEY } });
    expect(reserve.calls).toHaveLength(1);
  });

  it("rejects a video without the declared hash header before storing anything", async () => {
    const bucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const app = createApp(bucket, reserve);
    const token = await testAuth.signAccessJwt(TEST_WEB_AUD);

    const res = await videoUpload(app, token, { sha256: null });

    expect(res.status).toBe(400);
    expect(reserve.calls).toEqual([]);
    expect(bucket.objects.size).toBe(0);
  });

  it("refuses an article whose frontmatter has no slug, after authentication", async () => {
    const bucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const app = createApp(bucket, reserve);
    const token = await testAuth.signAccessJwt(TEST_WEB_AUD);

    // The mock's fixed page carries no slug in its frontmatter.
    const res = await webUpload(app, token, { articleId: "about.md" });

    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_FRONTMATTER",
    );
    expect(reserve.calls).toEqual([]);
    expect(bucket.objects.size).toBe(0);
  });
});
