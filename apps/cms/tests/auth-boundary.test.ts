import { exportJWK, generateKeyPair } from "jose";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createCmsServerApi } from "../src/server/api-app";
import { loadAccessAuthConfigFromEnv } from "../src/server/auth/access-jwt";
import {
  TEST_CLI_AUD,
  TEST_CLI_HOST,
  TEST_EMAIL,
  TEST_ISSUER,
  TEST_WEB_AUD,
  TEST_WEB_HOST,
  TEST_WEB_ORIGIN,
  useTestAuth,
} from "./test-auth";

// The reservation binding exists only inside a Worker (ADR-067); these tests
// never upload, so a permissive stand-in is enough to load the module.
vi.mock("../durable-objects/write-coordinator", () => ({
  reserveR2Write: async () => ({ ok: true as const, reservationId: 1 }),
  protectPublicCopies: async () => ({ ok: true as const }),
  trackPublicCopy: async () => {},
}));

const testAuth = useTestAuth();

describe("Access JWT authentication, actor separation, and origin boundary", () => {
  it("allows unauthenticated /api/health without leaking sensitive data", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const res = await app.request(`https://${TEST_WEB_HOST}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: { status: "ok", apiVersion: "1" },
    });
  });

  it("rejects missing, tampered, expired, wrong-issuer, wrong-aud, ambiguous-aud, and wrong-email JWTs", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });

    const missing = await app.request(`https://${TEST_WEB_HOST}/api/session`);
    expect(missing.status).toBe(401);

    const wrongKey = await testAuth.signAccessJwt({
      privateKey: testAuth.otherPrivateKey,
      aud: TEST_WEB_AUD,
      email: TEST_EMAIL,
    });
    const resWrongKey = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
      headers: { "cf-access-jwt-assertion": wrongKey },
    });
    expect(resWrongKey.status).toBe(401);

    const expired = await testAuth.signAccessJwt({
      aud: TEST_WEB_AUD,
      email: TEST_EMAIL,
      expiresIn: "-10s",
    });
    const resExpired = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
      headers: { "cf-access-jwt-assertion": expired },
    });
    expect(resExpired.status).toBe(401);

    const wrongIss = await testAuth.signAccessJwt({
      issuer: "https://evil.cloudflareaccess.com",
      aud: TEST_WEB_AUD,
      email: TEST_EMAIL,
    });
    const resWrongIss = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
      headers: { "cf-access-jwt-assertion": wrongIss },
    });
    expect(resWrongIss.status).toBe(401);

    const unknownAud = await testAuth.signAccessJwt({ aud: "other-app-aud", email: TEST_EMAIL });
    const resUnknownAud = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
      headers: { "cf-access-jwt-assertion": unknownAud },
    });
    expect(resUnknownAud.status).toBe(401);

    const ambiguousAud = await testAuth.signAccessJwt({
      aud: [TEST_WEB_AUD, TEST_CLI_AUD],
      email: TEST_EMAIL,
    });
    const resAmbiguous = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
      headers: { "cf-access-jwt-assertion": ambiguousAud },
    });
    expect(resAmbiguous.status).toBe(401);

    const wrongEmail = await testAuth.signAccessJwt({
      aud: TEST_WEB_AUD,
      email: "intruder@example.com",
    });
    const resWrongEmail = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
      headers: { "cf-access-jwt-assertion": wrongEmail },
    });
    expect(resWrongEmail.status).toBe(403);
    expect(((await resWrongEmail.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN",
    );
  });

  it("permits full Web flow including publish with valid cookie/header and matching Origin", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const webToken = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD, email: TEST_EMAIL });

    const sessionRes = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
      headers: { cookie: `CF_Authorization=${webToken}` },
    });
    expect(sessionRes.status).toBe(200);
    expect(await sessionRes.json()).toEqual({
      data: { actor: "web", email: TEST_EMAIL, apiVersion: "1" },
    });

    const createRes = await app.request(`https://${TEST_WEB_HOST}/api/articles`, {
      method: "POST",
      headers: {
        cookie: `CF_Authorization=${webToken}`,
        origin: TEST_WEB_ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "blog",
        slug: "web-created",
        title: "Web Created",
        category: "tech",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { data: { id: string; revision: string } };

    const publishRes = await app.request(`https://${TEST_WEB_HOST}/api/articles/publish`, {
      method: "POST",
      headers: {
        cookie: `CF_Authorization=${webToken}`,
        origin: TEST_WEB_ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: created.data.id,
        revision: created.data.revision,
      }),
    });
    expect(publishRes.status).toBe(200);
    const published = (await publishRes.json()) as { data: { status: string } };
    expect(published.data.status).toBe("published");
  });

  it("rejects a JSON body over 8 MiB with 413 in the standard error shape", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const webToken = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD, email: TEST_EMAIL });

    const res = await app.request(`https://${TEST_WEB_HOST}/api/articles`, {
      method: "POST",
      headers: {
        cookie: `CF_Authorization=${webToken}`,
        origin: TEST_WEB_ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "blog",
        slug: "oversized-json",
        body: "x".repeat(8 * 1024 * 1024 + 1),
      }),
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "The request body is too large.",
        hint: `Send a JSON body of at most ${8 * 1024 * 1024} bytes.`,
      },
    });
  });

  it("accepts an update whose 1,000,000-character body escapes to six bytes per character", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const webToken = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD, email: TEST_EMAIL });
    const headers = {
      cookie: `CF_Authorization=${webToken}`,
      origin: TEST_WEB_ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };

    const createRes = await app.request(`https://${TEST_WEB_HOST}/api/articles`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "blog", slug: "escaped-body" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { data: { id: string; revision: string } };

    // U+0001 is a valid body character at the schema maximum, and JSON
    // escapes it as \u0001: six bytes per character, past the old 5 MiB cap.
    const body = String.fromCharCode(1).repeat(1_000_000);
    const payload = JSON.stringify({ id: created.data.id, revision: created.data.revision, body });
    expect(new TextEncoder().encode(payload).byteLength).toBeGreaterThan(5 * 1024 * 1024);

    const res = await app.request(`https://${TEST_WEB_HOST}/api/articles/item`, {
      method: "PATCH",
      headers,
      body: payload,
    });

    expect(res.status).toBe(200);
    const updated = (await res.json()) as { data: { body: string } };
    expect(updated.data.body).toBe(body);
  });

  it("enforces Origin and Sec-Fetch-Site protection on Web state-changing endpoints", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const webToken = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD, email: TEST_EMAIL });

    const missingOrigin = await app.request(`https://${TEST_WEB_HOST}/api/articles`, {
      method: "POST",
      headers: {
        cookie: `CF_Authorization=${webToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "blog", slug: "no-origin" }),
    });
    expect(missingOrigin.status).toBe(403);
    expect(((await missingOrigin.json()) as { error: { code: string } }).error.code).toBe(
      "ORIGIN_MISMATCH",
    );

    const badOrigin = await app.request(`https://${TEST_WEB_HOST}/api/articles`, {
      method: "POST",
      headers: {
        cookie: `CF_Authorization=${webToken}`,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "blog", slug: "bad-origin" }),
    });
    expect(badOrigin.status).toBe(403);
    expect(((await badOrigin.json()) as { error: { code: string } }).error.code).toBe(
      "ORIGIN_MISMATCH",
    );

    const crossSite = await app.request(`https://${TEST_WEB_HOST}/api/articles`, {
      method: "POST",
      headers: {
        cookie: `CF_Authorization=${webToken}`,
        origin: TEST_WEB_ORIGIN,
        "sec-fetch-site": "cross-site",
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "blog", slug: "cross-site" }),
    });
    expect(crossSite.status).toBe(403);
    expect(((await crossSite.json()) as { error: { code: string } }).error.code).toBe(
      "ORIGIN_MISMATCH",
    );
  });

  it("rejects saving, settings changes and asset deletion from another site", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const webToken = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD, email: TEST_EMAIL });

    for (const [method, path] of [
      ["POST", "articles"],
      ["PATCH", "articles/item"],
      ["PUT", "settings"],
      ["DELETE", "assets"],
    ] as const) {
      const res = await app.request(`https://${TEST_WEB_HOST}/api/${path}`, {
        method,
        headers: {
          cookie: `CF_Authorization=${webToken}`,
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: "{}",
      });

      expect(res.status, method).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code, method).toBe(
        "ORIGIN_MISMATCH",
      );
    }
  });

  it("rejects cross-site and same-site browser reads on safe Web requests while allowing same-origin, none, and header-less reads", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const webToken = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD, email: TEST_EMAIL });

    for (const secFetchSite of ["cross-site", "same-site"]) {
      const res = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
        headers: {
          cookie: `CF_Authorization=${webToken}`,
          "sec-fetch-site": secFetchSite,
        },
      });
      expect(res.status, secFetchSite).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "ORIGIN_MISMATCH",
      );
    }

    for (const secFetchSite of ["same-origin", "none"]) {
      const res = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
        headers: {
          cookie: `CF_Authorization=${webToken}`,
          "sec-fetch-site": secFetchSite,
        },
      });
      expect(res.status, secFetchSite).toBe(200);
    }

    const withoutHeader = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
      headers: { cookie: `CF_Authorization=${webToken}` },
    });
    expect(withoutHeader.status).toBe(200);
  });

  it("permits CLI draft read/create/update via header, but rejects publish, cookies, browser Origin, and wrong host", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const cliToken = await testAuth.signAccessJwt({ aud: TEST_CLI_AUD, email: TEST_EMAIL });

    const sessionRes = await app.request(`https://${TEST_CLI_HOST}/api/session`, {
      headers: { "cf-access-jwt-assertion": cliToken },
    });
    expect(sessionRes.status).toBe(200);
    expect(await sessionRes.json()).toEqual({
      data: { actor: "cli", email: TEST_EMAIL, apiVersion: "1" },
    });

    const createRes = await app.request(`https://${TEST_CLI_HOST}/api/articles`, {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": cliToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "blog",
        slug: "cli-draft",
        title: "CLI Draft",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      data: { id: string; revision: string; updatedBy: string };
    };
    expect(created.data.updatedBy).toBe("cli");

    const updateRes = await app.request(`https://${TEST_CLI_HOST}/api/articles/item`, {
      method: "PATCH",
      headers: {
        "cf-access-jwt-assertion": cliToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: created.data.id,
        revision: created.data.revision,
        body: "Updated by CLI",
      }),
    });
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as { data: { revision: string; updatedBy: string } };
    expect(updated.data.updatedBy).toBe("cli");

    // CLI cannot rewrite the whole YAML, which holds the fields publishing sets (ADR-064)
    const rawRes = await app.request(`https://${TEST_CLI_HOST}/api/articles/item`, {
      method: "PATCH",
      headers: {
        "cf-access-jwt-assertion": cliToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: created.data.id,
        revision: updated.data.revision,
        frontmatterRaw: "isPublish: true\n",
      }),
    });
    expect(rawRes.status).toBe(403);
    expect(((await rawRes.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_FOR_CLI",
    );

    // CLI cannot publish
    const publishRes = await app.request(`https://${TEST_CLI_HOST}/api/articles/publish`, {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": cliToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: created.data.id,
        revision: updated.data.revision,
      }),
    });
    expect(publishRes.status).toBe(403);
    expect(((await publishRes.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_FOR_CLI",
    );

    // Nor run the publication check, unpublish, or delete (ADR-082)
    const publicationCheckRes = await app.request(
      `https://${TEST_CLI_HOST}/api/articles/publication-check?id=${created.data.id}`,
      { headers: { "cf-access-jwt-assertion": cliToken } },
    );
    expect(publicationCheckRes.status).toBe(403);
    expect(((await publicationCheckRes.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_FOR_CLI",
    );

    // Nor read the deploy status (ADR-083)
    const deployStatusRes = await app.request(
      `https://${TEST_CLI_HOST}/api/articles/deploy-status?commitSha=abc123`,
      { headers: { "cf-access-jwt-assertion": cliToken } },
    );
    expect(deployStatusRes.status).toBe(403);
    expect(((await deployStatusRes.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_FOR_CLI",
    );

    for (const path of ["/api/articles/unpublish", "/api/articles/delete"]) {
      const res = await app.request(`https://${TEST_CLI_HOST}${path}`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": cliToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: created.data.id, revision: updated.data.revision }),
      });
      expect(res.status, path).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "FORBIDDEN_FOR_CLI",
      );
    }

    // CLI cannot discard a draft either (ADR-061)
    const discardRes = await app.request(`https://${TEST_CLI_HOST}/api/articles/discard`, {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": cliToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: created.data.id,
        revision: updated.data.revision,
      }),
    });
    expect(discardRes.status).toBe(403);
    expect(((await discardRes.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_FOR_CLI",
    );

    // Nor duplicate an article (ADR-063)
    const duplicateRes = await app.request(`https://${TEST_CLI_HOST}/api/articles/duplicate`, {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": cliToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: created.data.id,
        revision: updated.data.revision,
        slug: "cli-copy",
      }),
    });
    expect(duplicateRes.status).toBe(403);
    expect(((await duplicateRes.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_FOR_CLI",
    );

    // Nor restore a version (ADR-061)
    const commit = "0".repeat(40);
    const restoreRes = await app.request(`https://${TEST_CLI_HOST}/api/articles/restore`, {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": cliToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: created.data.id, revision: updated.data.revision, commit }),
    });
    expect(restoreRes.status).toBe(403);
    expect(((await restoreRes.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_FOR_CLI",
    );

    // Nor read history, including the removed-article list (ADR-061)
    for (const path of [
      `/api/articles/history?id=${created.data.id}`,
      `/api/articles/history/versions?id=${created.data.id}`,
      `/api/articles/version?id=${created.data.id}&commit=${commit}`,
      "/api/articles?removed=true",
    ]) {
      const historyRes = await app.request(`https://${TEST_CLI_HOST}${path}`, {
        headers: { "cf-access-jwt-assertion": cliToken },
      });
      expect(historyRes.status, path).toBe(403);
      expect(((await historyRes.json()) as { error: { code: string } }).error.code).toBe(
        "FORBIDDEN_FOR_CLI",
      );
    }

    // CLI token sent as cookie-only is rejected
    const cookieOnly = await app.request(`https://${TEST_CLI_HOST}/api/session`, {
      headers: { cookie: `CF_Authorization=${cliToken}` },
    });
    expect(cookieOnly.status).toBe(401);

    // CLI mutation carrying a browser Origin header is rejected
    const withBrowserOrigin = await app.request(`https://${TEST_CLI_HOST}/api/articles`, {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": cliToken,
        origin: TEST_WEB_ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "blog", slug: "cli-origin" }),
    });
    expect(withBrowserOrigin.status).toBe(403);
    expect(((await withBrowserOrigin.json()) as { error: { code: string } }).error.code).toBe(
      "ORIGIN_MISMATCH",
    );

    // Host-to-aud mismatches
    const cliToWebHost = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
      headers: { "cf-access-jwt-assertion": cliToken },
    });
    expect(cliToWebHost.status).toBe(403);
    expect(((await cliToWebHost.json()) as { error: { code: string } }).error.code).toBe(
      "HOST_AUD_MISMATCH",
    );

    const webToken = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD, email: TEST_EMAIL });
    const webToCliHost = await app.request(`https://${TEST_CLI_HOST}/api/session`, {
      headers: { "cf-access-jwt-assertion": webToken },
    });
    expect(webToCliHost.status).toBe(403);
    expect(((await webToCliHost.json()) as { error: { code: string } }).error.code).toBe(
      "HOST_AUD_MISMATCH",
    );
  });

  it("handles optimistic revision conflict, duplicate slug, and unknown endpoints cleanly", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const cliToken = await testAuth.signAccessJwt({ aud: TEST_CLI_AUD, email: TEST_EMAIL });

    const conflict = await app.request(`https://${TEST_CLI_HOST}/api/articles/item`, {
      method: "PATCH",
      headers: {
        "cf-access-jwt-assertion": cliToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: "blog/phase0-hello-world.md",
        revision: "stale-revision",
        title: "Conflict",
      }),
    });
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: { code: string } }).error.code).toBe(
      "REVISION_CONFLICT",
    );

    const duplicate = await app.request(`https://${TEST_CLI_HOST}/api/articles`, {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": cliToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "blog",
        slug: "phase0-hello-world",
      }),
    });
    expect(duplicate.status).toBe(409);
    expect(((await duplicate.json()) as { error: { code: string } }).error.code).toBe(
      "SLUG_ALREADY_USED",
    );

    const notFound = await app.request(`https://${TEST_CLI_HOST}/api/nonexistent`, {
      headers: { "cf-access-jwt-assertion": cliToken },
    });
    expect(notFound.status).toBe(404);
    expect(((await notFound.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND");
  });

  it("fails closed when auth environment configuration is missing or invalid", async () => {
    expect(() => loadAccessAuthConfigFromEnv({})).toThrow();

    expect(() =>
      loadAccessAuthConfigFromEnv({
        CF_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
        WEB_ACCESS_AUD: "same",
        CLI_ACCESS_AUD: "same",
        ALLOWED_EMAIL: TEST_EMAIL,
        WEB_ORIGIN: TEST_WEB_ORIGIN,
      }),
    ).toThrow();

    expect(() =>
      loadAccessAuthConfigFromEnv({
        CF_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
        WEB_ACCESS_AUD: "w",
        CLI_ACCESS_AUD: "c",
        ALLOWED_EMAIL: TEST_EMAIL,
        WEB_ORIGIN: TEST_WEB_ORIGIN,
        WEB_ALLOWED_HOST: TEST_WEB_HOST,
      }),
    ).toThrow();

    expect(() =>
      loadAccessAuthConfigFromEnv({
        CF_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
        CF_ACCESS_JWKS_JSON: '{"keys":[{"kty":"EC"}]}',
        CF_ACCESS_ISSUER: TEST_ISSUER,
        WEB_ACCESS_AUD: "w",
        CLI_ACCESS_AUD: "c",
        ALLOWED_EMAIL: TEST_EMAIL,
        WEB_ORIGIN: TEST_WEB_ORIGIN,
      }),
    ).toThrow();

    const remoteConfig = loadAccessAuthConfigFromEnv({
      CF_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
      WEB_ACCESS_AUD: TEST_WEB_AUD,
      CLI_ACCESS_AUD: TEST_CLI_AUD,
      ALLOWED_EMAIL: TEST_EMAIL,
      WEB_ORIGIN: TEST_WEB_ORIGIN,
      WEB_ALLOWED_HOST: TEST_WEB_HOST,
      CLI_ALLOWED_HOST: TEST_CLI_HOST,
    });
    expect(remoteConfig.jwks).toEqual({
      kind: "remote",
      jwksUrl: "https://myteam.cloudflareaccess.com/cdn-cgi/access/certs",
    });

    const app = createCmsServerApi({
      resolveConfig: (c) => loadAccessAuthConfigFromEnv((c.env ?? {}) as Record<string, unknown>),
    });
    const res = await app.request(`https://${TEST_WEB_HOST}/api/session`);
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "AUTH_CONFIG_INVALID",
    );
  });

  describe("auth environment configuration", () => {
    const VALID_ENV = {
      CF_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
      WEB_ACCESS_AUD: TEST_WEB_AUD,
      CLI_ACCESS_AUD: TEST_CLI_AUD,
      ALLOWED_EMAIL: TEST_EMAIL,
      WEB_ORIGIN: TEST_WEB_ORIGIN,
      WEB_ALLOWED_HOST: TEST_WEB_HOST,
      CLI_ALLOWED_HOST: TEST_CLI_HOST,
    };
    const { CF_ACCESS_TEAM_DOMAIN: _teamDomain, ...envWithoutKeys } = VALID_ENV;
    const localKeys = (jwks: string) => ({
      ...envWithoutKeys,
      CF_ACCESS_ISSUER: TEST_ISSUER,
      CF_ACCESS_JWKS_JSON: jwks,
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const refused: Array<[name: string, env: Record<string, unknown>]> = [
      ["one host for both the Web and the CLI", { ...VALID_ENV, CLI_ALLOWED_HOST: TEST_WEB_HOST }],
      [
        "one host in different letter cases",
        { ...VALID_ENV, CLI_ALLOWED_HOST: TEST_WEB_HOST.toUpperCase() },
      ],
      ["only one of the two hosts", { ...VALID_ENV, WEB_ALLOWED_HOST: undefined }],
      ["a blank audience", { ...VALID_ENV, CLI_ACCESS_AUD: "  " }],
      ["a Web origin that is not a URL", { ...VALID_ENV, WEB_ORIGIN: "cms" }],
      ["a Web origin with another scheme", { ...VALID_ENV, WEB_ORIGIN: "ftp://cms.example" }],
      ["a Web origin with a path", { ...VALID_ENV, WEB_ORIGIN: `${TEST_WEB_ORIGIN}/edit` }],
      ["a Web origin with a query", { ...VALID_ENV, WEB_ORIGIN: `${TEST_WEB_ORIGIN}/?a=1` }],
      ["no key source", envWithoutKeys],
      ["keys that are not JSON", localKeys("{")],
      ["keys that are not an object", localKeys("1")],
      ["an empty key set", localKeys('{"keys":[]}')],
      [
        "local keys without an issuer",
        { ...localKeys('{"keys":[{"kty":"EC"}]}'), CF_ACCESS_ISSUER: undefined },
      ],
    ];

    for (const [name, env] of refused) {
      it(`refuses ${name}`, () => {
        expect(() => loadAccessAuthConfigFromEnv(env)).toThrow(
          expect.objectContaining({ status: 500, code: "AUTH_CONFIG_INVALID" }),
        );
      });
    }

    it("lets only local development leave out both hosts", () => {
      const env = { ...VALID_ENV, WEB_ALLOWED_HOST: undefined, CLI_ALLOWED_HOST: undefined };

      expect(loadAccessAuthConfigFromEnv(env).webAllowedHost).toBeUndefined();

      vi.stubEnv("DEV", false);
      expect(() => loadAccessAuthConfigFromEnv(env)).toThrow(
        expect.objectContaining({ status: 500, code: "AUTH_CONFIG_INVALID" }),
      );
    });

    it("accepts local keys with an issuer, and an http origin for local development", () => {
      const config = loadAccessAuthConfigFromEnv({
        ...localKeys('{"keys":[{"kty":"EC"}]}'),
        WEB_ORIGIN: "http://localhost:5173",
      });

      expect(config).toMatchObject({
        issuer: TEST_ISSUER,
        webOrigin: "http://localhost:5173",
        jwks: { kind: "local", jwks: { keys: [{ kty: "EC" }] } },
      });
    });

    it("accepts a team domain with or without a scheme, and ignores surrounding spaces", () => {
      for (const domain of [
        "myteam.cloudflareaccess.com",
        "https://myteam.cloudflareaccess.com",
        " https://myteam.cloudflareaccess.com/ ",
      ]) {
        const config = loadAccessAuthConfigFromEnv({ ...VALID_ENV, CF_ACCESS_TEAM_DOMAIN: domain });

        expect(config, domain).toMatchObject({
          issuer: "https://myteam.cloudflareaccess.com",
          jwks: {
            kind: "remote",
            jwksUrl: "https://myteam.cloudflareaccess.com/cdn-cgi/access/certs",
          },
        });
      }
    });

    it("compares the email and both hosts without regard to letter case", async () => {
      const app = createCmsServerApi({
        resolveConfig: () => ({
          ...loadAccessAuthConfigFromEnv({
            ...VALID_ENV,
            ALLOWED_EMAIL: TEST_EMAIL.toUpperCase(),
            WEB_ALLOWED_HOST: TEST_WEB_HOST.toUpperCase(),
            CLI_ALLOWED_HOST: TEST_CLI_HOST.toUpperCase(),
          }),
          issuer: TEST_ISSUER,
          jwks: testAuth.authConfig.jwks,
        }),
      });

      for (const [host, aud] of [
        [TEST_WEB_HOST, TEST_WEB_AUD],
        [TEST_CLI_HOST, TEST_CLI_AUD],
      ] as const) {
        const token = await testAuth.signAccessJwt({ aud, email: TEST_EMAIL });
        const res = await app.request(`https://${host}/api/session`, {
          headers: { "cf-access-jwt-assertion": token, host: host.toUpperCase() },
        });

        expect(res.status, host).toBe(200);
      }
    });

    it("trusts the Host header over the request URL when matching the host boundary", async () => {
      const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
      const cliToken = await testAuth.signAccessJwt({ aud: TEST_CLI_AUD, email: TEST_EMAIL });

      const res = await app.request(`https://${TEST_CLI_HOST}/api/session`, {
        headers: { "cf-access-jwt-assertion": cliToken, host: TEST_WEB_HOST },
      });

      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "HOST_AUD_MISMATCH",
      );
    });
  });

  it("accepts RS256, the algorithm Cloudflare Access signs with", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "test-key-1", alg: "RS256", use: "sig" };
    const app = createCmsServerApi({
      resolveConfig: () => ({
        ...testAuth.authConfig,
        jwks: { kind: "local", jwks: { keys: [jwk] } },
      }),
    });
    const token = await testAuth.signAccessJwt({
      aud: TEST_WEB_AUD,
      email: TEST_EMAIL,
      privateKey,
      alg: "RS256",
    });

    const res = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
      headers: { "cf-access-jwt-assertion": token },
    });

    expect(res.status).toBe(200);
  });

  it("rejects a token without an email", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const token = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD });

    const res = await app.request(`https://${TEST_WEB_HOST}/api/session`, {
      headers: { "cf-access-jwt-assertion": token },
    });

    expect(res.status).toBe(403);
  });

  it("serves backlinks to the web UI and the CLI only when authenticated", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const cliToken = await testAuth.signAccessJwt({ aud: TEST_CLI_AUD, email: TEST_EMAIL });
    const url = `https://${TEST_CLI_HOST}/api/articles/backlinks?id=about.md`;

    const anonymous = await app.request(url);
    expect(anonymous.status).toBe(401);

    const allowed = await app.request(url, {
      headers: { "cf-access-jwt-assertion": cliToken },
    });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ data: [] });

    const webToken = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD, email: TEST_EMAIL });
    const fromWeb = await app.request(
      `https://${TEST_WEB_HOST}/api/articles/backlinks?id=about.md`,
      { headers: { "cf-access-jwt-assertion": webToken, origin: TEST_WEB_ORIGIN } },
    );
    expect(fromWeb.status).toBe(200);

    const outsideTree = await app.request(
      `https://${TEST_CLI_HOST}/api/articles/backlinks?id=../secret.md`,
      { headers: { "cf-access-jwt-assertion": cliToken } },
    );
    expect(outsideTree.status).toBe(400);
  });

  it("returns sync-state to authenticated web and cli actors and reflects draft and publish changes", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const webToken = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD, email: TEST_EMAIL });
    const cliToken = await testAuth.signAccessJwt({ aud: TEST_CLI_AUD, email: TEST_EMAIL });

    const anonymous = await app.request(`https://${TEST_WEB_HOST}/api/articles/sync-state`);
    expect(anonymous.status).toBe(401);

    const initialCli = await app.request(`https://${TEST_CLI_HOST}/api/articles/sync-state`, {
      headers: { "cf-access-jwt-assertion": cliToken },
    });
    expect(initialCli.status).toBe(200);
    const initialBody = (await initialCli.json()) as {
      data: { mainVersion: string; drafts: Record<string, string> };
    };
    expect(initialBody.data.mainVersion).toBeTruthy();
    expect(initialBody.data.drafts["blog/phase0-hello-world.md"]).toBeTruthy();
    expect(initialBody.data.drafts["product/sample-project.md"]).toBeUndefined();

    const createRes = await app.request(`https://${TEST_WEB_HOST}/api/articles`, {
      method: "POST",
      headers: {
        cookie: `CF_Authorization=${webToken}`,
        origin: TEST_WEB_ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "blog",
        slug: "sync-check",
        title: "Sync Check",
        category: "tech",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { data: { id: string; revision: string } };

    const afterCreate = await app.request(`https://${TEST_WEB_HOST}/api/articles/sync-state`, {
      headers: { cookie: `CF_Authorization=${webToken}` },
    });
    expect(afterCreate.status).toBe(200);
    const afterCreateBody = (await afterCreate.json()) as {
      data: { mainVersion: string; drafts: Record<string, string> };
    };
    expect(afterCreateBody.data.mainVersion).toBe(initialBody.data.mainVersion);
    expect(afterCreateBody.data.drafts[created.data.id]).toBe(created.data.revision);

    const publishRes = await app.request(`https://${TEST_WEB_HOST}/api/articles/publish`, {
      method: "POST",
      headers: {
        cookie: `CF_Authorization=${webToken}`,
        origin: TEST_WEB_ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: created.data.id, revision: created.data.revision }),
    });
    expect(publishRes.status).toBe(200);

    const afterPublish = await app.request(`https://${TEST_CLI_HOST}/api/articles/sync-state`, {
      headers: { "cf-access-jwt-assertion": cliToken },
    });
    const afterPublishBody = (await afterPublish.json()) as {
      data: { mainVersion: string; drafts: Record<string, string> };
    };
    expect(afterPublishBody.data.mainVersion).not.toBe(initialBody.data.mainVersion);
    expect(afterPublishBody.data.drafts[created.data.id]).toBeUndefined();
  });

  it("serves publication-check, unpublish, and delete to Web, and refuses an invalid publish with 422", async () => {
    const app = createCmsServerApi({ resolveConfig: () => testAuth.authConfig });
    const webToken = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD, email: TEST_EMAIL });
    const webHeaders = {
      cookie: `CF_Authorization=${webToken}`,
      origin: TEST_WEB_ORIGIN,
      "content-type": "application/json",
    };

    const createRes = await app.request(`https://${TEST_WEB_HOST}/api/articles`, {
      method: "POST",
      headers: webHeaders,
      body: JSON.stringify({
        type: "blog",
        slug: "pub-flow",
        title: "Pub Flow",
        category: "tech",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { data: { id: string; revision: string } };

    const checkRes = await app.request(
      `https://${TEST_WEB_HOST}/api/articles/publication-check?id=${created.data.id}`,
      { headers: webHeaders },
    );
    expect(checkRes.status).toBe(200);
    expect(await checkRes.json()).toEqual({
      data: {
        action: "publish",
        frontmatterIssues: [],
        referenceIssues: [],
        assetsToCopy: [],
        missingAssets: [],
      },
    });

    const publishRes = await app.request(`https://${TEST_WEB_HOST}/api/articles/publish`, {
      method: "POST",
      headers: webHeaders,
      body: JSON.stringify({ id: created.data.id, revision: created.data.revision }),
    });
    expect(publishRes.status).toBe(200);
    const publishedBody = (await publishRes.json()) as { data: { commitSha: string } };

    const deployStatusRes = await app.request(
      `https://${TEST_WEB_HOST}/api/articles/deploy-status?commitSha=${publishedBody.data.commitSha}`,
      { headers: webHeaders },
    );
    expect(deployStatusRes.status).toBe(200);
    // The mock store has no GitHub runs to read, so the state is unknown (ADR-083).
    expect(await deployStatusRes.json()).toEqual({
      data: { status: "unknown", runUrl: null },
    });

    const updateCheckRes = await app.request(
      `https://${TEST_WEB_HOST}/api/articles/publication-check?id=${created.data.id}`,
      { headers: webHeaders },
    );
    expect(((await updateCheckRes.json()) as { data: { action: string } }).data.action).toBe(
      "update",
    );

    const published = (await (
      await app.request(`https://${TEST_WEB_HOST}/api/articles/item?id=${created.data.id}`, {
        headers: webHeaders,
      })
    ).json()) as { data: { revision: string } };
    const unpublishRes = await app.request(`https://${TEST_WEB_HOST}/api/articles/unpublish`, {
      method: "POST",
      headers: webHeaders,
      body: JSON.stringify({ id: created.data.id, revision: published.data.revision }),
    });
    expect(unpublishRes.status).toBe(200);
    expect(await unpublishRes.json()).toEqual({
      data: expect.objectContaining({ id: created.data.id, status: "unpublished" }),
    });

    const unpublished = (await (
      await app.request(`https://${TEST_WEB_HOST}/api/articles/item?id=${created.data.id}`, {
        headers: webHeaders,
      })
    ).json()) as { data: { revision: string } };
    const deleteRes = await app.request(`https://${TEST_WEB_HOST}/api/articles/delete`, {
      method: "POST",
      headers: webHeaders,
      body: JSON.stringify({ id: created.data.id, revision: unpublished.data.revision }),
    });
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({
      data: expect.objectContaining({ id: created.data.id }),
    });

    const goneRes = await app.request(
      `https://${TEST_WEB_HOST}/api/articles/item?id=${created.data.id}`,
      { headers: webHeaders },
    );
    expect(goneRes.status).toBe(404);

    // A career pair with one half stops publishing with 422 (ADR-082).
    const invalidCreate = await app.request(`https://${TEST_WEB_HOST}/api/articles`, {
      method: "POST",
      headers: webHeaders,
      body: JSON.stringify({
        type: "blog",
        slug: "pub-invalid",
        title: "Pub Invalid",
        category: "tech",
      }),
    });
    const invalid = (await invalidCreate.json()) as {
      data: { id: string; revision: string; frontmatterRaw: string };
    };
    const updateRes = await app.request(`https://${TEST_WEB_HOST}/api/articles/item`, {
      method: "PATCH",
      headers: webHeaders,
      body: JSON.stringify({
        id: invalid.data.id,
        revision: invalid.data.revision,
        frontmatterRaw: `${invalid.data.frontmatterRaw}careerDate: 2026-01-01\n`,
      }),
    });
    expect(updateRes.status).toBe(200);
    const edited = (await updateRes.json()) as { data: { revision: string } };

    const invalidPublishRes = await app.request(`https://${TEST_WEB_HOST}/api/articles/publish`, {
      method: "POST",
      headers: webHeaders,
      body: JSON.stringify({ id: invalid.data.id, revision: edited.data.revision }),
    });
    expect(invalidPublishRes.status).toBe(422);
    const invalidBody = (await invalidPublishRes.json()) as {
      error: { code: string; details?: { issues: Array<{ field: string | null }> } };
    };
    expect(invalidBody.error.code).toBe("INVALID_FRONTMATTER");
    expect(invalidBody.error.details?.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "careerDate" })]),
    );
  });
});
