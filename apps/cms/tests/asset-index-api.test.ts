import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from "jose";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { createCmsServerApi } from "../src/server/api-app";
import type { AccessAuthConfig } from "../src/server/auth/access-jwt";
import { createMockArticleHandlers } from "../src/server/mock/article-store";
import { createInMemoryAssetIndex, type AssetIndexStore } from "../src/server/r2/asset-manager";
import type { IndexedAsset } from "../src/server/r2/asset-index";
import { FakeAssetBucket, fakeReserve, webpBytes } from "./fake-asset-bucket";

// The reservation binding exists only inside a Worker (ADR-067); these tests
// inject their own reservation through the mock store instead of using it.
vi.mock("../durable-objects/write-coordinator", () => ({
  reserveR2Write: async () => ({ ok: true as const }),
  recordIndexedAsset: async () => {},
  deleteIndexedAsset: async () => {},
  listIndexedAssets: async () => [],
  replaceIndexedScopeAssets: async () => {},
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

function entry(key: string, uploadedAt: number): IndexedAsset {
  return { key, scope: "draft", size: 10, contentType: "image/webp", uploadedAt };
}

function createApp(
  bucket: FakeAssetBucket,
  assetIndex: AssetIndexStore,
  now: () => number = () => NOW,
) {
  return createCmsServerApi({
    resolveConfig: () => authConfig,
    handlers: createMockArticleHandlers({
      assetUpload: {
        bucket,
        reserveR2Write: fakeReserve().reserveR2Write,
        now,
        assetIndex,
      },
    }),
  });
}

async function webHeaders(token: string, mutation = false): Promise<Record<string, string>> {
  const headers: Record<string, string> = { cookie: `CF_Authorization=${token}` };
  if (mutation) {
    headers.origin = TEST_WEB_ORIGIN;
    headers["sec-fetch-site"] = "same-origin";
  }
  return headers;
}

async function uploadViaApi(
  app: ReturnType<typeof createApp>,
  token: string,
  idempotencyKey = "upload-1",
): Promise<string> {
  const res = await app.request(
    `https://${TEST_WEB_HOST}/api/assets?articleId=${encodeURIComponent(ARTICLE_ID)}`,
    {
      method: "POST",
      headers: {
        ...(await webHeaders(token, true)),
        "content-type": "image/webp",
        "idempotency-key": idempotencyKey,
      },
      body: BODY,
    },
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { data: { key: string } };
  return body.data.key;
}

describe("asset index endpoints over HTTP (ADR-072)", () => {
  it("lists uploaded assets for both web and cli actors", async () => {
    const bucket = new FakeAssetBucket();
    const app = createApp(bucket, createInMemoryAssetIndex());
    const webToken = await signAccessJwt(TEST_WEB_AUD);
    const cliToken = await signAccessJwt(TEST_CLI_AUD);
    const key = await uploadViaApi(app, webToken);

    const fromWeb = await app.request(`https://${TEST_WEB_HOST}/api/assets/list`, {
      headers: await webHeaders(webToken),
    });
    expect(fromWeb.status).toBe(200);
    expect(await fromWeb.json()).toEqual({
      data: [
        { key, scope: "draft", size: BODY.byteLength, contentType: "image/webp", uploadedAt: NOW },
      ],
    });

    const fromCli = await app.request(`https://${TEST_CLI_HOST}/api/assets/list`, {
      headers: { "cf-access-jwt-assertion": cliToken },
    });
    expect(fromCli.status).toBe(200);
    expect(
      ((await fromCli.json()) as { data: IndexedAsset[] }).data.map((item) => item.key),
    ).toEqual([key]);

    const filtered = await app.request(`https://${TEST_CLI_HOST}/api/assets/list?q=PHASE0-HELLO`, {
      headers: { "cf-access-jwt-assertion": cliToken },
    });
    expect(filtered.status).toBe(200);
    expect(((await filtered.json()) as { data: IndexedAsset[] }).data).toHaveLength(1);

    expect(bucket.listCalls).toEqual([]);
  });

  it("serves orphans to web only and excludes assets referenced by current articles", async () => {
    const bucket = new FakeAssetBucket();
    const assetIndex = createInMemoryAssetIndex();
    const app = createApp(bucket, assetIndex);
    const webToken = await signAccessJwt(TEST_WEB_AUD);
    const cliToken = await signAccessJwt(TEST_CLI_AUD);
    const referencedKey = await uploadViaApi(app, webToken);
    await assetIndex.record(entry("assets/gone-post-9000.webp", 9000));

    // Reference the uploaded image from the mock draft's body.
    const articleRes = await app.request(
      `https://${TEST_WEB_HOST}/api/articles/item?id=${encodeURIComponent(ARTICLE_ID)}`,
      { headers: await webHeaders(webToken) },
    );
    const article = (await articleRes.json()) as { data: { revision: string } };
    const patch = await app.request(`https://${TEST_WEB_HOST}/api/articles/item`, {
      method: "PATCH",
      headers: { ...(await webHeaders(webToken, true)), "content-type": "application/json" },
      body: JSON.stringify({
        id: ARTICLE_ID,
        revision: article.data.revision,
        body: `![[${referencedKey}]]`,
      }),
    });
    expect(patch.status).toBe(200);

    const fromWeb = await app.request(`https://${TEST_WEB_HOST}/api/assets/orphans`, {
      headers: await webHeaders(webToken),
    });
    expect(fromWeb.status).toBe(200);
    expect(await fromWeb.json()).toEqual({
      data: [entry("assets/gone-post-9000.webp", 9000)],
    });

    const fromCli = await app.request(`https://${TEST_CLI_HOST}/api/assets/orphans`, {
      headers: { "cf-access-jwt-assertion": cliToken },
    });
    expect(fromCli.status).toBe(403);
    expect(((await fromCli.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_FOR_CLI",
    );
  });

  it("deletes an orphan for web only, deletes the body, and keeps idempotency records", async () => {
    const bucket = new FakeAssetBucket();
    const assetIndex = createInMemoryAssetIndex();
    const app = createApp(bucket, assetIndex);
    const webToken = await signAccessJwt(TEST_WEB_AUD);
    const cliToken = await signAccessJwt(TEST_CLI_AUD);
    const key = "assets/gone-post-9000.webp";
    const recordKey = `idempotency/assets/${"a".repeat(64)}.json`;
    bucket.seed(key, "image");
    bucket.seed(recordKey, JSON.stringify({ inputSha256: "b".repeat(64), assetKey: key }));
    await assetIndex.record(entry(key, 9000));

    const fromCli = await app.request(
      `https://${TEST_CLI_HOST}/api/assets?key=${encodeURIComponent(key)}`,
      { method: "DELETE", headers: { "cf-access-jwt-assertion": cliToken } },
    );
    expect(fromCli.status).toBe(403);
    expect(bucket.objects.has(key)).toBe(true);

    const fromWeb = await app.request(
      `https://${TEST_WEB_HOST}/api/assets?key=${encodeURIComponent(key)}`,
      { method: "DELETE", headers: await webHeaders(webToken, true) },
    );
    expect(fromWeb.status).toBe(200);
    expect(await fromWeb.json()).toEqual({ data: { deleted: true, key } });
    expect(bucket.objects.has(key)).toBe(false);
    expect(bucket.objects.has(recordKey)).toBe(true);
    expect(bucket.deletes).toEqual([key]);
    expect(await assetIndex.list()).toEqual([]);
  });

  it("refuses to delete a referenced asset over HTTP with ASSET_IN_USE", async () => {
    const bucket = new FakeAssetBucket();
    const assetIndex = createInMemoryAssetIndex();
    const app = createApp(bucket, assetIndex);
    const webToken = await signAccessJwt(TEST_WEB_AUD);
    const key = await uploadViaApi(app, webToken);

    const articleRes = await app.request(
      `https://${TEST_WEB_HOST}/api/articles/item?id=${encodeURIComponent(ARTICLE_ID)}`,
      { headers: await webHeaders(webToken) },
    );
    const article = (await articleRes.json()) as { data: { revision: string } };
    const patch = await app.request(`https://${TEST_WEB_HOST}/api/articles/item`, {
      method: "PATCH",
      headers: { ...(await webHeaders(webToken, true)), "content-type": "application/json" },
      body: JSON.stringify({
        id: ARTICLE_ID,
        revision: article.data.revision,
        body: `![[${key}]]`,
      }),
    });
    expect(patch.status).toBe(200);

    const res = await app.request(
      `https://${TEST_WEB_HOST}/api/assets?key=${encodeURIComponent(key)}`,
      { method: "DELETE", headers: await webHeaders(webToken, true) },
    );

    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      error: { code: string; details?: { referencedBy: string[] } };
    };
    expect(body.error.code).toBe("ASSET_IN_USE");
    expect(body.error.details?.referencedBy).toEqual([ARTICLE_ID]);
    expect(bucket.objects.has(key)).toBe(true);
    expect(bucket.deletes).toEqual([]);
  });

  it("rebuilds the index for web only, reserving and paging through the bucket", async () => {
    const bucket = new FakeAssetBucket();
    bucket.listPageSize = 1;
    const keyA = "assets/alpha-post-1000.webp";
    const keyB = "assets/beta-post-2000.webp";
    bucket.seed(keyA, "a", undefined, "image/webp", new Date(1000));
    bucket.seed(keyB, "bb", undefined, "image/webp", new Date(2000));
    const assetIndex = createInMemoryAssetIndex();
    await assetIndex.record(entry("assets/stale-post-9000.webp", 9000));
    const app = createApp(bucket, assetIndex);
    const webToken = await signAccessJwt(TEST_WEB_AUD);
    const cliToken = await signAccessJwt(TEST_CLI_AUD);

    const fromCli = await app.request(`https://${TEST_CLI_HOST}/api/assets/index/rebuild`, {
      method: "POST",
      headers: { "cf-access-jwt-assertion": cliToken },
    });
    expect(fromCli.status).toBe(403);
    expect(bucket.listCalls).toEqual([]);

    const fromWeb = await app.request(`https://${TEST_WEB_HOST}/api/assets/index/rebuild`, {
      method: "POST",
      headers: await webHeaders(webToken, true),
    });
    expect(fromWeb.status).toBe(200);
    expect(await fromWeb.json()).toEqual({ data: { scope: "draft", count: 2, pages: 2 } });
    expect(await assetIndex.list()).toEqual([
      { key: keyB, scope: "draft", size: 2, contentType: "image/webp", uploadedAt: 2000 },
      { key: keyA, scope: "draft", size: 1, contentType: "image/webp", uploadedAt: 1000 },
    ]);
  });
});
