import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from "jose";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { createCmsServerApi } from "../src/server/api-app";
import type { AccessAuthConfig } from "../src/server/auth/access-jwt";
import { createMockArticleHandlers } from "../src/server/mock/article-store";
import { FakeAssetBucket, fakeReserve, webpBytes, type FakeReserve } from "./fake-asset-bucket";

// The reservation binding exists only inside a Worker (ADR-067); these tests
// inject their own reservation through the mock store instead of using it.
vi.mock("../durable-objects/write-coordinator", () => ({
  reserveR2Write: async () => ({ ok: true as const }),
}));

const TEST_ISSUER = "https://example-team.cloudflareaccess.com";
const TEST_WEB_AUD = "web-aud-123";
const TEST_CLI_AUD = "cli-aud-456";
const TEST_EMAIL = "owner@example.com";
const TEST_WEB_HOST = "cms.suzuuuuu09.com";
const TEST_CLI_HOST = "cms-cli.suzuuuuu09.com";
const TEST_WEB_ORIGIN = `https://${TEST_WEB_HOST}`;
// The mock draft's frontmatter slug (apps/cms/src/server/mock/article-store.ts).
const ARTICLE_ID = "blog/phase0-hello-world.md";
const NOW = 1_700_000_000_000;
const EXPECTED_KEY = `assets/phase0-hello-world-${NOW}.webp`;
const BODY = webpBytes("image");

let signingPrivateKey: CryptoKey;
let authConfig: AccessAuthConfig;

async function signAccessJwt(aud: string): Promise<string> {
  return new SignJWT({ email: TEST_EMAIL })
    .setProtectedHeader({ alg: "ES256", kid: "test-key-1", typ: "JWT" })
    .setIssuer(TEST_ISSUER)
    .setIssuedAt()
    .setExpirationTime("1h")
    .setAudience(aud)
    .sign(signingPrivateKey);
}

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  signingPrivateKey = privateKey;
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "test-key-1";
  publicJwk.alg = "ES256";
  publicJwk.use = "sig";
  const jwks: JSONWebKeySet = { keys: [publicJwk] };
  authConfig = {
    issuer: TEST_ISSUER,
    webAud: TEST_WEB_AUD,
    cliAud: TEST_CLI_AUD,
    allowedEmail: TEST_EMAIL,
    webOrigin: TEST_WEB_ORIGIN,
    webAllowedHost: TEST_WEB_HOST,
    cliAllowedHost: TEST_CLI_HOST,
    jwks: { kind: "local", jwks },
  };
});

function createApp(bucket?: FakeAssetBucket, reserve?: FakeReserve) {
  return createCmsServerApi({
    resolveConfig: () => authConfig,
    handlers: createMockArticleHandlers({
      assetUpload: {
        bucket,
        reserveR2Write: (reserve ?? fakeReserve()).reserveR2Write,
        now: () => NOW,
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
    idempotencyKey?: string;
    origin?: string | null;
  } = {},
) {
  const headers: Record<string, string> = {
    cookie: `CF_Authorization=${token}`,
    "content-type": overrides.contentType ?? "image/webp",
    "sec-fetch-site": "same-origin",
  };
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
    const token = await signAccessJwt(TEST_WEB_AUD);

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
    const token = await signAccessJwt(TEST_CLI_AUD);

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
    const token = await signAccessJwt(TEST_WEB_AUD);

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
    const app = createCmsServerApi({ resolveConfig: () => authConfig });
    const token = await signAccessJwt(TEST_CLI_AUD);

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
    const token = await signAccessJwt(TEST_WEB_AUD);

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

  it("refuses an article whose frontmatter has no slug, after authentication", async () => {
    const bucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const app = createApp(bucket, reserve);
    const token = await signAccessJwt(TEST_WEB_AUD);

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
