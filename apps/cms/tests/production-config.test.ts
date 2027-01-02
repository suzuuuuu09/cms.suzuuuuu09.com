import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createFakePublicCopies } from "./fake-public-copies";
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

// The coordinator Durable Object binding only exists inside a Worker (ADR-067, ADR-072).
vi.mock("../durable-objects/write-coordinator", () => ({
  reserveR2Write: async () => ({ ok: true as const, reservationId: 1 }),
  releaseReservedBytes: async () => undefined,
  recordIndexedAsset: async () => undefined,
  deleteIndexedAsset: async () => undefined,
  listIndexedAssets: async () => [],
  replaceIndexedScopeAssets: async () => undefined,
  protectPublicCopies: async () => ({ ok: true as const }),
  trackPublicCopy: async () => undefined,
}));

const testAuth = useTestAuth();

const { privateKey: TEST_GITHUB_PRIVATE_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const GITHUB_ENV = {
  GITHUB_APP_ID: "12345",
  GITHUB_APP_PRIVATE_KEY: TEST_GITHUB_PRIVATE_KEY,
  GITHUB_CONTENT_OWNER: "owner",
  GITHUB_CONTENT_REPO: "repo",
} as const;

const HOST_ENV = {
  WEB_ALLOWED_HOST: TEST_WEB_HOST,
  CLI_ALLOWED_HOST: TEST_CLI_HOST,
} as const;

function baseAuthEnv(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { jwks } = testAuth.authConfig;
  if (jwks.kind !== "local") {
    throw new Error("Expected local JWKS in testAuth");
  }
  return {
    CF_ACCESS_JWKS_JSON: JSON.stringify(jwks.jwks),
    CF_ACCESS_ISSUER: TEST_ISSUER,
    WEB_ACCESS_AUD: TEST_WEB_AUD,
    CLI_ACCESS_AUD: TEST_CLI_AUD,
    ALLOWED_EMAIL: TEST_EMAIL,
    WEB_ORIGIN: TEST_WEB_ORIGIN,
    ...overrides,
  };
}

async function loadApiHandler() {
  vi.resetModules();
  const { handleCmsApiRequest } = await import("../src/server/api-app");
  return handleCmsApiRequest;
}

async function webRequest(host: string, path: string): Promise<Request> {
  const token = await testAuth.signAccessJwt({ aud: TEST_WEB_AUD, email: TEST_EMAIL });
  return new Request(`https://${host}${path}`, {
    headers: { cookie: `CF_Authorization=${token}` },
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("production build configuration guards", () => {
  describe("GITHUB_* on GET /api/articles in production", () => {
    it("fails with 500 UPSTREAM_MISCONFIGURED when all four GitHub variables are unset", async () => {
      vi.stubEnv("DEV", false);
      const handleCmsApiRequest = await loadApiHandler();
      const env = baseAuthEnv(HOST_ENV);

      const res = await handleCmsApiRequest(await webRequest(TEST_WEB_HOST, "/api/articles"), env);
      const body = (await res.json()) as { error?: { code?: string } };

      expect(res.status).toBe(500);
      expect(body.error?.code).toBe("UPSTREAM_MISCONFIGURED");
    });

    it.each(Object.keys(GITHUB_ENV) as Array<keyof typeof GITHUB_ENV>)(
      "fails with 500 UPSTREAM_MISCONFIGURED naming %s when it is missing",
      async (missingKey) => {
        vi.stubEnv("DEV", false);
        const handleCmsApiRequest = await loadApiHandler();
        const partialGitHub: Record<string, unknown> = { ...GITHUB_ENV };
        delete partialGitHub[missingKey];
        const env = baseAuthEnv({ ...HOST_ENV, ...partialGitHub });

        const res = await handleCmsApiRequest(
          await webRequest(TEST_WEB_HOST, "/api/articles"),
          env,
        );
        const body = (await res.json()) as { error?: { code?: string; message?: string } };

        expect(res.status).toBe(500);
        expect(body.error?.code).toBe("UPSTREAM_MISCONFIGURED");
        expect(body.error?.message).toContain(missingKey);
      },
    );

    it("fails with 500 UPSTREAM_MISCONFIGURED when DRAFTS_DB is missing", async () => {
      vi.stubEnv("DEV", false);
      const handleCmsApiRequest = await loadApiHandler();
      const env = baseAuthEnv({ ...HOST_ENV, ...GITHUB_ENV });

      const res = await handleCmsApiRequest(await webRequest(TEST_WEB_HOST, "/api/articles"), env);
      const body = (await res.json()) as { error?: { code?: string; message?: string } };

      expect(res.status).toBe(500);
      expect(body.error?.code).toBe("UPSTREAM_MISCONFIGURED");
      expect(body.error?.message).toContain("DRAFTS_DB");
    });

    it("calls GitHub instead of the mock store when all four GitHub variables are set", async () => {
      vi.stubEnv("DEV", false);
      const requestedUrls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = input instanceof Request ? input.url : String(input);
          requestedUrls.push(url);
          if (url.startsWith("https://api.github.com/")) {
            return new Response(JSON.stringify({ message: "stubbed upstream error" }), {
              status: 503,
            });
          }
          throw new Error(`Unexpected network request: ${url}`);
        }),
      );

      const handleCmsApiRequest = await loadApiHandler();
      const fakeDb = {
        prepare: () => ({
          bind: function () {
            return this;
          },
          first: async () => ({ mode: "github" }),
          all: async () => ({ results: [], meta: { changes: 0 } }),
          run: async () => ({ results: [], meta: { changes: 0 } }),
        }),
        batch: async () => [],
      };
      const env = baseAuthEnv({ ...HOST_ENV, ...GITHUB_ENV, DRAFTS_DB: fakeDb });

      const res = await handleCmsApiRequest(await webRequest(TEST_WEB_HOST, "/api/articles"), env);
      const raw = await res.text();
      const body = JSON.parse(raw) as { error?: { code?: string } };

      expect(requestedUrls.some((url) => url.startsWith("https://api.github.com/"))).toBe(true);
      expect(body.error?.code).not.toBe("UPSTREAM_MISCONFIGURED");
      expect(raw).not.toContain("mockrev:");
      expect(res.status).toBe(503);
    });
  });

  describe("allowed host variables on GET /api/session in production", () => {
    it("fails with 500 AUTH_CONFIG_INVALID when both host variables are unset", async () => {
      vi.stubEnv("DEV", false);
      const handleCmsApiRequest = await loadApiHandler();
      const env = baseAuthEnv();

      const res = await handleCmsApiRequest(await webRequest(TEST_WEB_HOST, "/api/session"), env);
      const body = (await res.json()) as { error?: { code?: string } };

      expect(res.status).toBe(500);
      expect(body.error?.code).toBe("AUTH_CONFIG_INVALID");
    });

    it.each([
      ["WEB_ALLOWED_HOST only", { WEB_ALLOWED_HOST: TEST_WEB_HOST }],
      ["CLI_ALLOWED_HOST only", { CLI_ALLOWED_HOST: TEST_CLI_HOST }],
    ])("fails with 500 AUTH_CONFIG_INVALID when %s is set", async (_label, hosts) => {
      vi.stubEnv("DEV", false);
      const handleCmsApiRequest = await loadApiHandler();
      const env = baseAuthEnv(hosts);

      const res = await handleCmsApiRequest(await webRequest(TEST_WEB_HOST, "/api/session"), env);
      const body = (await res.json()) as { error?: { code?: string } };

      expect(res.status).toBe(500);
      expect(body.error?.code).toBe("AUTH_CONFIG_INVALID");
    });

    it("allows the matching host and rejects a mismatched host when both host variables are set", async () => {
      vi.stubEnv("DEV", false);
      const handleCmsApiRequest = await loadApiHandler();
      const env = baseAuthEnv(HOST_ENV);

      const allowed = await handleCmsApiRequest(
        await webRequest(TEST_WEB_HOST, "/api/session"),
        env,
      );
      expect(allowed.status).toBe(200);

      const mismatched = await handleCmsApiRequest(
        await webRequest(TEST_CLI_HOST, "/api/session"),
        env,
      );
      const body = (await mismatched.json()) as { error?: { code?: string } };
      expect(mismatched.status).toBe(403);
      expect(body.error?.code).toBe("HOST_AUD_MISMATCH");
    });
  });

  describe("the scheduled public copy sweep", () => {
    async function loadSweep() {
      vi.resetModules();
      const { runPublicCopySweep } = await import("../src/server/r2/run-public-copy-sweep");
      return (env: Record<string, unknown>) =>
        runPublicCopySweep(env, createFakePublicCopies().store);
    }

    it("fails in production when the GitHub variables are unset", async () => {
      vi.stubEnv("DEV", false);
      const runPublicCopySweep = await loadSweep();

      await expect(runPublicCopySweep({})).rejects.toThrow("GITHUB_APP_ID");
    });

    it("fails when GitHub is configured without the R2 bindings", async () => {
      vi.stubEnv("DEV", false);
      const runPublicCopySweep = await loadSweep();

      await expect(runPublicCopySweep({ ...GITHUB_ENV })).rejects.toThrow("PUBLIC_ASSETS");
    });

    it("fails when GitHub and R2 are configured without DRAFTS_DB", async () => {
      vi.stubEnv("DEV", false);
      const runPublicCopySweep = await loadSweep();
      const bucket = {
        head: async () => null,
        get: async () => null,
        put: async () => {},
        delete: async () => {},
      };

      await expect(
        runPublicCopySweep({ ...GITHUB_ENV, DRAFT_ASSETS: bucket, PUBLIC_ASSETS: bucket }),
      ).rejects.toThrow("DRAFTS_DB");
    });
  });

  describe("local development defaults", () => {
    it("uses the mock store when GITHUB_* and host variables are all unset", async () => {
      const handleCmsApiRequest = await loadApiHandler();
      const env = baseAuthEnv();

      const res = await handleCmsApiRequest(await webRequest(TEST_WEB_HOST, "/api/articles"), env);
      const body = (await res.json()) as { data?: Array<{ revision: string }> };

      expect(res.status).toBe(200);
      expect(body.data?.some((item) => item.revision.startsWith("mockrev:"))).toBe(true);
    });
  });
});
