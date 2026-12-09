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
const KEY = `assets/phase0-hello-world-${NOW}.webp`;
const BODY = webpBytes("stored image");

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

async function webGet(
  app: ReturnType<typeof createApp>,
  key: string,
  token?: string,
  headers: Record<string, string> = {},
) {
  return app.request(`https://${TEST_WEB_HOST}/api/assets?key=${encodeURIComponent(key)}`, {
    method: "GET",
    headers: {
      ...(token !== undefined ? { cookie: `CF_Authorization=${token}` } : {}),
      origin: TEST_WEB_ORIGIN,
      "sec-fetch-site": "same-origin",
      ...headers,
    },
  });
}

async function cliGet(app: ReturnType<typeof createApp>, key: string, token: string) {
  return app.request(`https://${TEST_CLI_HOST}/api/assets?key=${encodeURIComponent(key)}`, {
    method: "GET",
    headers: { "cf-access-jwt-assertion": token },
  });
}

describe("GET /api/assets over HTTP (ADR-069)", () => {
  it("returns a stored image to the web actor with cache and safety headers, reading R2 once", async () => {
    const bucket = new FakeAssetBucket();
    bucket.seed(KEY, BODY, undefined, "image/webp");
    const app = createApp(bucket);
    const token = await signAccessJwt(TEST_WEB_AUD);

    const res = await webGet(app, KEY, token);

    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BODY);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("etag")).toBe(bucket.etagOf(KEY));
    expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(bucket.gets).toEqual([KEY]);
    expect(bucket.heads).toEqual([]);
  });

  it("answers octet-stream when the stored object has no content type", async () => {
    const bucket = new FakeAssetBucket();
    bucket.seed(KEY, BODY);
    const app = createApp(bucket);
    const token = await signAccessJwt(TEST_WEB_AUD);

    const res = await webGet(app, KEY, token);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("returns the bytes a preceding upload stored, under the uploaded key", async () => {
    const bucket = new FakeAssetBucket();
    const app = createApp(bucket);
    const token = await signAccessJwt(TEST_WEB_AUD);
    const body = webpBytes("uploaded then downloaded");

    const created = await app.request(
      `https://${TEST_WEB_HOST}/api/assets?articleId=${encodeURIComponent(ARTICLE_ID)}`,
      {
        method: "POST",
        headers: {
          cookie: `CF_Authorization=${token}`,
          "content-type": "image/webp",
          "idempotency-key": "download-roundtrip-1",
          origin: TEST_WEB_ORIGIN,
          "sec-fetch-site": "same-origin",
        },
        body,
      },
    );
    expect(created.status).toBe(201);
    const { data } = (await created.json()) as { data: { key: string } };
    expect(data.key).toBe(KEY);

    bucket.gets.length = 0;
    bucket.heads.length = 0;
    const res = await webGet(app, data.key, token);

    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(body);
    expect(bucket.gets).toEqual([KEY]);
    expect(bucket.heads).toEqual([]);
  });

  it("downloads for the CLI actor, which the CLI read permission covers", async () => {
    const bucket = new FakeAssetBucket();
    bucket.seed(KEY, BODY, undefined, "image/webp");
    const app = createApp(bucket);
    const token = await signAccessJwt(TEST_CLI_AUD);

    const res = await cliGet(app, KEY, token);

    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BODY);
    expect(bucket.gets).toEqual([KEY]);
  });

  it("rejects an unauthenticated download and an incompatible API version, reading nothing", async () => {
    const bucket = new FakeAssetBucket();
    bucket.seed(KEY, BODY, undefined, "image/webp");
    const app = createApp(bucket);
    const token = await signAccessJwt(TEST_WEB_AUD);

    const anonymous = await webGet(app, KEY);
    expect(anonymous.status).toBe(401);

    const wrongVersion = await webGet(app, KEY, token, {
      "x-cms-client-api-version": "999",
    });
    expect(wrongVersion.status).toBe(426);
    expect(((await wrongVersion.json()) as { error: { code: string } }).error.code).toBe(
      "INCOMPATIBLE_API_VERSION",
    );

    expect(bucket.gets).toEqual([]);
    expect(bucket.heads).toEqual([]);
  });

  it("answers 404 for a missing key and 400 for keys no upload created, without extra reads", async () => {
    const bucket = new FakeAssetBucket();
    bucket.seed(KEY, BODY, undefined, "image/webp");
    const app = createApp(bucket);
    const token = await signAccessJwt(TEST_WEB_AUD);

    const missing = await webGet(app, "assets/never-stored-1700000000000.webp", token);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND");
    expect(bucket.gets).toEqual(["assets/never-stored-1700000000000.webp"]);

    bucket.gets.length = 0;
    for (const key of [
      `idempotency/assets/${"a".repeat(64)}.json`,
      "../assets/phase0-hello-world-1700000000000.webp",
      "assets/PHASE0-HELLO-WORLD-1700000000000.webp",
      "assets/phase0-hello-world-1700000000000.png",
      "phase0-hello-world-1700000000000.webp",
    ]) {
      const res = await webGet(app, key, token);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "VALIDATION_ERROR",
      );
    }
    expect(bucket.gets).toEqual([]);
    expect(bucket.heads).toEqual([]);

    const noKey = await app.request(`https://${TEST_WEB_HOST}/api/assets`, {
      method: "GET",
      headers: {
        cookie: `CF_Authorization=${token}`,
        origin: TEST_WEB_ORIGIN,
        "sec-fetch-site": "same-origin",
      },
    });
    expect(noKey.status).toBe(400);
  });

  it("answers 503 when no bucket is configured, and reads nothing", async () => {
    const app = createCmsServerApi({ resolveConfig: () => authConfig });
    const token = await signAccessJwt(TEST_CLI_AUD);

    const res = await cliGet(app, KEY, token);

    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "ASSET_STORAGE_UNAVAILABLE",
    );
  });
});
