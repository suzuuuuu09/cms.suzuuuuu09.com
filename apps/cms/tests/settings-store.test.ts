import { generateKeyPairSync } from "node:crypto";
import {
  type CmsApiHttpError,
  defaultCmsSettings,
  SETTINGS_BRANCH_REF,
  SETTINGS_FILE_PATH,
} from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { createCmsServerApi } from "../src/server/api-app";
import type { AccessAuthConfig } from "../src/server/auth/access-jwt";
import { createGitHubArticleHandlers } from "../src/server/github/article-store";
import { createHttpGitHubGateway } from "../src/server/github/http-gateway";
import { createMockArticleHandlers } from "../src/server/mock/article-store";
import { FakeGitHub } from "./fake-github";

// The reservation binding exists only inside a Worker (ADR-067); settings
// routes never upload, so a permissive stand-in is enough to load the module.
vi.mock("../durable-objects/write-coordinator", () => ({
  reserveR2Write: async () => ({ ok: true as const }),
  recordIndexedAsset: async () => {},
  deleteIndexedAsset: async () => {},
  listIndexedAssets: async () => [],
  replaceIndexedScopeAssets: async () => {},
}));

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };
const cli: CmsApiPrincipal = { actor: "cli", email: "owner@example.com", aud: "cli-aud" };

const PUBLISHED_ID = "blog/hello.md";
const PUBLISHED_FILE = [
  "---",
  "title: Hello",
  "slug: hello",
  "isPublish: true",
  "publishDate: 2026-01-02",
  "publishedOnce: true",
  "---",
  "Hello body.",
  "",
].join("\n");

function setup() {
  const github = new FakeGitHub({ [PUBLISHED_ID]: PUBLISHED_FILE });
  const handlers = createGitHubArticleHandlers(github);
  return { github, handlers };
}

async function rejectionOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  return (await promise.then(
    () => expect.unreachable("expected a rejection"),
    (error: unknown) => error,
  )) as CmsApiHttpError;
}

function customSettings(quality = 80) {
  const settings = defaultCmsSettings();
  settings.image.quality = quality;
  return settings;
}

describe("settings on GitHub (ADR-073)", () => {
  it("returns defaults with a null revision when the settings branch does not exist", async () => {
    const { handlers } = setup();

    const doc = await handlers.getSettings(web);

    expect(doc).toEqual({ revision: null, settings: defaultCmsSettings() });
  });

  it("creates the branch as an orphan commit holding only settings.json on first save", async () => {
    const { github, handlers } = setup();
    const mainBefore = github.refs.get("refs/heads/main");
    const settings = customSettings();

    const saved = await handlers.updateSettings(web, { revision: null, settings });

    expect(saved.settings).toEqual(settings);
    expect(saved.revision).not.toBeNull();
    const revision = saved.revision ?? "";
    expect(github.refs.get(SETTINGS_BRANCH_REF)).toBe(revision);
    expect(github.parentOf(revision)).toBeNull();
    expect([...(github.commits.get(revision)?.files.keys() ?? [])]).toEqual([SETTINGS_FILE_PATH]);
    expect(JSON.parse(github.fileAt(SETTINGS_BRANCH_REF, SETTINGS_FILE_PATH) ?? "")).toEqual(
      settings,
    );
    expect(github.fileAt("refs/heads/main", SETTINGS_FILE_PATH)).toBeUndefined();
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toBe(PUBLISHED_FILE);
    expect(github.refs.get("refs/heads/main")).toBe(mainBefore);
    expect(github.messageAt(revision)).toBe("Update CMS settings\n\nCMS-Actor: web");

    // Reading it back through the store returns the same document.
    expect(await handlers.getSettings(cli)).toEqual(saved);
  });

  it("chains later saves onto the previous settings commit", async () => {
    const { github, handlers } = setup();
    const first = await handlers.updateSettings(web, {
      revision: null,
      settings: customSettings(80),
    });
    const secondSettings = customSettings(90);
    const second = await handlers.updateSettings(web, {
      revision: first.revision,
      settings: secondSettings,
    });

    expect(github.parentOf(second.revision ?? "")).toBe(first.revision);
    expect(JSON.parse(github.fileAt(SETTINGS_BRANCH_REF, SETTINGS_FILE_PATH) ?? "")).toEqual(
      secondSettings,
    );
    expect(await handlers.getSettings(web)).toEqual(second);
  });

  it("answers 409 with the latest settings for a stale revision", async () => {
    const { handlers } = setup();
    const first = await handlers.updateSettings(web, {
      revision: null,
      settings: customSettings(80),
    });
    const second = await handlers.updateSettings(web, {
      revision: first.revision,
      settings: customSettings(85),
    });

    const conflict = await rejectionOf(
      handlers.updateSettings(web, { revision: first.revision, settings: customSettings(70) }),
    );

    expect(conflict.status).toBe(409);
    expect(conflict.code).toBe("REVISION_CONFLICT");
    expect(conflict.details).toEqual({ latest: second });
  });

  it("answers 409 with the latest settings when a parallel first save already created the branch", async () => {
    const { handlers } = setup();
    const first = await handlers.updateSettings(web, {
      revision: null,
      settings: customSettings(80),
    });

    const error = await rejectionOf(
      handlers.updateSettings(web, { revision: null, settings: customSettings(90) }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(error.details).toEqual({ latest: first });
  });

  it("answers 409 with the latest settings for a nonexistent revision without creating a commit", async () => {
    const { github, handlers } = setup();
    const first = await handlers.updateSettings(web, {
      revision: null,
      settings: customSettings(80),
    });

    for (const revision of ["does-not-exist", ""]) {
      const commitsBefore = github.createdCommits;

      const conflict = await rejectionOf(
        handlers.updateSettings(web, { revision, settings: customSettings(70) }),
      );

      expect(conflict.status).toBe(409);
      expect(conflict.code).toBe("REVISION_CONFLICT");
      expect(conflict.details).toEqual({ latest: first });
      expect(github.createdCommits).toBe(commitsBefore);
    }
  });

  it("answers 503 instead of 409 when updateRefs is rejected but the ref did not move", async () => {
    const { github, handlers } = setup();
    const first = await handlers.updateSettings(web, {
      revision: null,
      settings: customSettings(80),
    });
    // `refuse` rejects without moving any ref: a rule/transient refusal, not
    // another device's save racing this one.
    github.faults.push("refuse");

    const error = await rejectionOf(
      handlers.updateSettings(web, { revision: first.revision, settings: customSettings(90) }),
    );

    expect(error.status).toBe(503);
    expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
  });

  it("refuses broken JSON and an unsupported schemaVersion with 422", async () => {
    const { github, handlers } = setup();

    for (const text of ["{broken", JSON.stringify({ ...customSettings(), schemaVersion: 2 })]) {
      const oid = await github.createCommit({
        parentOid: null,
        message: "Broken settings",
        files: [{ path: SETTINGS_FILE_PATH, text }],
      });
      github.refs.set(SETTINGS_BRANCH_REF, oid);

      const error = await rejectionOf(handlers.getSettings(web));
      expect(error.status).toBe(422);
      expect(error.code).toBe("INVALID_SETTINGS");
    }
  });

  it("refuses settings.json with unknown keys with 422", async () => {
    const { github, handlers } = setup();
    const withUnknownImageKey = customSettings();
    const texts = [
      JSON.stringify({ ...customSettings(), unknownKey: true }),
      JSON.stringify({
        ...customSettings(),
        image: { ...withUnknownImageKey.image, unknownKey: true },
      }),
      // A textlint override naming an unbundled rule is invalid settings
      // too, so reading it back is a 422 the dialog must not overwrite.
      JSON.stringify({
        ...customSettings(),
        textlint: { rules: { "unknown-rule": true } },
      }),
    ];

    for (const text of texts) {
      const oid = await github.createCommit({
        parentOid: null,
        message: "Settings with an unknown key",
        files: [{ path: SETTINGS_FILE_PATH, text }],
      });
      github.refs.set(SETTINGS_BRANCH_REF, oid);

      const error = await rejectionOf(handlers.getSettings(web));
      expect(error.status).toBe(422);
      expect(error.code).toBe("INVALID_SETTINGS");
    }
  });

  it("refuses unknown keys on update with 400", async () => {
    const { handlers } = setup();
    const settingsWithUnknownKey = { ...customSettings(), unknownKey: true };

    const error = await rejectionOf(
      handlers.updateSettings(web, {
        revision: null,
        settings: settingsWithUnknownKey as never,
      }),
    );

    expect(error.status).toBe(400);
    expect(error.code).toBe("VALIDATION_ERROR");
  });

  it("still answers 409 when the latest settings cannot be read", async () => {
    const { github, handlers } = setup();
    const oid = await github.createCommit({
      parentOid: null,
      message: "Broken settings",
      files: [{ path: SETTINGS_FILE_PATH, text: "{broken" }],
    });
    github.refs.set(SETTINGS_BRANCH_REF, oid);

    const error = await rejectionOf(
      handlers.updateSettings(web, { revision: null, settings: customSettings() }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("REVISION_CONFLICT");
  });
});

describe("http gateway orphan commits (ADR-073)", () => {
  it("creates a tree without base_tree and a commit without parents for a null parent", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/installation")) {
        return new Response(JSON.stringify({ id: 42 }), { status: 200 });
      }
      if (url.endsWith("/access_tokens")) {
        return new Response(
          JSON.stringify({ token: "inst-token", expires_at: "2099-01-01T00:00:00Z" }),
          { status: 200 },
        );
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push({ url, body });
      if (url.endsWith("/git/trees")) {
        expect(body).not.toHaveProperty("base_tree");
        return new Response(JSON.stringify({ sha: "tree-1" }), { status: 201 });
      }
      if (url.endsWith("/git/commits")) {
        return new Response(JSON.stringify({ sha: "commit-1" }), { status: 201 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const gateway = createHttpGitHubGateway(
      { appId: "1", privateKey, owner: "owner", repo: "repo" },
      fetchMock,
    );

    const oid = await gateway.createCommit({
      parentOid: null,
      message: "Update CMS settings\n\nCMS-Actor: web",
      files: [{ path: SETTINGS_FILE_PATH, text: "{}\n" }],
    });

    expect(oid).toBe("commit-1");
    const commitBody = bodies.find((item) => item.url.endsWith("/git/commits"))?.body;
    expect(commitBody).toEqual({
      message: "Update CMS settings\n\nCMS-Actor: web",
      tree: "tree-1",
      parents: [],
    });
  });
});

// -- HTTP / auth boundary through the mock store --

const TEST_ISSUER = "https://example-team.cloudflareaccess.com";
const TEST_WEB_AUD = "web-aud-123";
const TEST_CLI_AUD = "cli-aud-456";
const TEST_EMAIL = "owner@example.com";
const TEST_WEB_HOST = "cms.suzuuuuu09.com";
const TEST_CLI_HOST = "cms-cli.suzuuuuu09.com";
const TEST_WEB_ORIGIN = `https://${TEST_WEB_HOST}`;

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
  authConfig = {
    issuer: TEST_ISSUER,
    webAud: TEST_WEB_AUD,
    cliAud: TEST_CLI_AUD,
    allowedEmail: TEST_EMAIL,
    webOrigin: TEST_WEB_ORIGIN,
    webAllowedHost: TEST_WEB_HOST,
    cliAllowedHost: TEST_CLI_HOST,
    jwks: { kind: "local", jwks: { keys: [publicJwk] } },
  };
});

function createApp() {
  return createCmsServerApi({
    resolveConfig: () => authConfig,
    handlers: createMockArticleHandlers(),
  });
}

describe("settings endpoints over HTTP", () => {
  it("serves GET to web and cli, and PUT to web only", async () => {
    const app = createApp();
    const webToken = await signAccessJwt(TEST_WEB_AUD);
    const cliToken = await signAccessJwt(TEST_CLI_AUD);
    const settings = customSettings(88);

    const fromCli = await app.request(`https://${TEST_CLI_HOST}/api/settings`, {
      headers: { "cf-access-jwt-assertion": cliToken },
    });
    expect(fromCli.status).toBe(200);
    expect(await fromCli.json()).toEqual({
      data: { revision: null, settings: defaultCmsSettings() },
    });

    const fromWeb = await app.request(`https://${TEST_WEB_HOST}/api/settings`, {
      headers: { cookie: `CF_Authorization=${webToken}` },
    });
    expect(fromWeb.status).toBe(200);

    const putCli = await app.request(`https://${TEST_CLI_HOST}/api/settings`, {
      method: "PUT",
      headers: { "cf-access-jwt-assertion": cliToken, "content-type": "application/json" },
      body: JSON.stringify({ revision: null, settings }),
    });
    expect(putCli.status).toBe(403);
    expect(((await putCli.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_FOR_CLI",
    );

    const putWeb = await app.request(`https://${TEST_WEB_HOST}/api/settings`, {
      method: "PUT",
      headers: {
        cookie: `CF_Authorization=${webToken}`,
        origin: TEST_WEB_ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ revision: null, settings }),
    });
    expect(putWeb.status).toBe(200);
    const putBody = (await putWeb.json()) as { data: { revision: string; settings: unknown } };
    expect(putBody.data.settings).toEqual(settings);
    expect(putBody.data.revision).toBeTruthy();

    const invalid = await app.request(`https://${TEST_WEB_HOST}/api/settings`, {
      method: "PUT",
      headers: {
        cookie: `CF_Authorization=${webToken}`,
        origin: TEST_WEB_ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ revision: putBody.data.revision, settings: customSettings(0) }),
    });
    expect(invalid.status).toBe(400);
  });

  it("rejects a PUT whose textlint rules name an unbundled rule", async () => {
    const app = createApp();
    const webToken = await signAccessJwt(TEST_WEB_AUD);
    const settings = customSettings(88);
    settings.textlint.rules = { "unknown-rule": true };

    const put = await app.request(`https://${TEST_WEB_HOST}/api/settings`, {
      method: "PUT",
      headers: {
        cookie: `CF_Authorization=${webToken}`,
        origin: TEST_WEB_ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ revision: null, settings }),
    });

    expect(put.status).toBe(400);

    // The rejected save left the stored settings untouched.
    const fromWeb = await app.request(`https://${TEST_WEB_HOST}/api/settings`, {
      headers: { cookie: `CF_Authorization=${webToken}` },
    });
    expect(fromWeb.status).toBe(200);
    expect(await fromWeb.json()).toEqual({
      data: { revision: null, settings: defaultCmsSettings() },
    });
  });

  it("answers 409 with the latest settings through the mock store", async () => {
    const app = createApp();
    const webToken = await signAccessJwt(TEST_WEB_AUD);
    const headers = {
      cookie: `CF_Authorization=${webToken}`,
      origin: TEST_WEB_ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };

    const put = await app.request(`https://${TEST_WEB_HOST}/api/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ revision: null, settings: customSettings(80) }),
    });
    expect(put.status).toBe(200);
    const saved = (await put.json()) as { data: { revision: string; settings: unknown } };

    const conflict = await app.request(`https://${TEST_WEB_HOST}/api/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ revision: null, settings: customSettings(90) }),
    });
    expect(conflict.status).toBe(409);
    const body = (await conflict.json()) as {
      error: { code: string; details?: { latest: { revision: string; settings: unknown } } };
    };
    expect(body.error.code).toBe("REVISION_CONFLICT");
    expect(body.error.details?.latest).toEqual(saved.data);
  });
});
