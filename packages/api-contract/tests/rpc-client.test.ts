import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createCmsRpcClient } from "../src/client";
import {
  type ArticleDocument,
  CMS_API_VERSION,
  CMS_API_VERSION_HEADER,
  CMS_CLIENT_API_VERSION_HEADER,
  CmsApiHttpError,
} from "../src/schemas";
import { type CmsApiAuthHooks, createCmsApiApp, type CmsApiHandlers } from "../src/server";

const LIFECYCLE_ID = "20261206T000000Z-abc123";
const VERSION = {
  commit: "a".repeat(40),
  committedDate: "2026-12-06T00:05:00.000Z",
  actor: "web" as const,
  restoredFrom: null,
};

function createTestApiApp(hookOverrides: Partial<CmsApiAuthHooks> = {}) {
  const discarded = new Map<string, ArticleDocument>();
  const articles = new Map<string, ArticleDocument>([
    [
      "blog/sample.md",
      {
        id: "blog/sample.md",
        type: "blog",
        slug: "sample",
        title: "Sample",
        tags: ["ts"],
        status: "draft",
        hasDraft: true,
        onMain: false,
        revision: "rev-1",
        updatedAt: "2026-12-02T00:00:00.000Z",
        updatedBy: "web",
        body: "Hello",
        frontmatterRaw: "title: Sample\n",
        ref: "draft",
      },
    ],
  ]);

  const handlers: CmsApiHandlers = {
    async listArticles() {
      const items = Array.from(articles.values()).map(
        ({ body: _b, frontmatterRaw: _f, ref: _r, ...s }) => s,
      );
      return { items, meta: { total: items.length, nextCursor: null } };
    },
    async getSyncState() {
      const drafts: Record<string, string> = {};
      for (const [id, doc] of articles.entries()) {
        if (doc.hasDraft) {
          drafts[id] = doc.revision;
        }
      }
      return { mainVersion: "main-v1", drafts };
    },
    async getArticle(_principal, query) {
      const found = articles.get(query.id);
      if (!found) {
        throw new CmsApiHttpError(404, "NOT_FOUND", "Not found");
      }
      return found;
    },
    async listBacklinks(_principal, query) {
      const target = articles.get(query.id);
      if (!target) {
        throw new CmsApiHttpError(404, "NOT_FOUND", "Not found");
      }
      return [];
    },
    async createArticle(principal, input) {
      const id = `${input.type}/${input.slug}.md`;
      const created = {
        id,
        type: input.type,
        slug: input.slug,
        title: input.title ?? input.slug,
        tags: input.tags ?? [],
        status: "draft" as const,
        hasDraft: true,
        onMain: false,
        revision: "rev-1",
        updatedAt: "2026-12-02T00:00:00.000Z",
        updatedBy: principal.actor,
        body: input.body ?? "",
        frontmatterRaw: "",
        ref: "draft" as const,
      };
      articles.set(id, created);
      return created;
    },
    async updateArticle(principal, input) {
      const found = articles.get(input.id);
      if (!found) {
        throw new CmsApiHttpError(404, "NOT_FOUND", "Not found");
      }
      const next = {
        ...found,
        title: input.title ?? found.title,
        tags: input.clearTags ? [] : (input.tags ?? found.tags),
        body: input.body ?? found.body,
        revision: "rev-2",
        updatedBy: principal.actor,
      };
      articles.set(input.id, next);
      return next;
    },
    async publishArticle(_principal, input) {
      return {
        id: input.id,
        status: "published" as const,
        publishedAt: "2026-12-02T00:00:00.000Z",
        commitSha: "abc123",
      };
    },
    async getPublicationCheck(_principal, query) {
      if (!articles.has(query.id)) {
        throw new CmsApiHttpError(404, "NOT_FOUND", "Not found");
      }
      return {
        action: "publish" as const,
        frontmatterIssues: [],
        referenceIssues: [],
        assetsToCopy: [],
        missingAssets: [],
      };
    },
    async getDeployStatus() {
      return { status: "unknown" as const, runUrl: null };
    },
    async unpublishArticle(_principal, input) {
      return { id: input.id, status: "unpublished" as const, commitSha: "def456" };
    },
    async deleteArticle(_principal, input) {
      articles.delete(input.id);
      return { id: input.id, commitSha: "ghi789" };
    },
    async discardDraft(_principal, input) {
      const found = articles.get(input.id);
      if (!found) {
        throw new CmsApiHttpError(404, "NOT_FOUND", "Not found");
      }
      discarded.set(input.id, found);
      articles.delete(input.id);
      return { id: input.id, lifecycleId: LIFECYCLE_ID, article: null };
    },
    async listHistory(_principal, query) {
      return discarded.has(query.id)
        ? [
            {
              lifecycleId: LIFECYCLE_ID,
              state: "discarded" as const,
              startedAt: "2026-12-06T00:00:00.000Z",
            },
          ]
        : [];
    },
    async listVersions(_principal, query) {
      return discarded.has(query.id) && query.lifecycle === LIFECYCLE_ID ? [VERSION] : [];
    },
    async getVersion(_principal, query) {
      const found = discarded.get(query.id);
      if (!found || query.commit !== VERSION.commit) {
        throw new CmsApiHttpError(404, "NOT_FOUND", `No such version of '${query.id}'.`);
      }
      return {
        id: query.id,
        ...VERSION,
        frontmatterRaw: found.frontmatterRaw,
        body: found.body,
      };
    },
    async duplicateArticle(_principal, input) {
      const source = articles.get(input.id);
      if (!source) {
        throw new CmsApiHttpError(404, "NOT_FOUND", `Article '${input.id}' was not found.`);
      }
      return { ...source, id: `blog/${input.slug}.md`, slug: input.slug };
    },
    async uploadAsset(_principal, input) {
      return { key: `assets/${input.articleId}.webp`, created: true };
    },
    async getAsset(_principal, query) {
      if (query.key !== "assets/sample-1700000000000.webp") {
        throw new CmsApiHttpError(404, "NOT_FOUND", "Not found");
      }
      const bytes = new TextEncoder().encode("RIFF----WEBPimage");
      return {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        contentType: "image/webp",
        etag: '"rpc-etag"',
      };
    },
    async listAssets(_principal, query) {
      return query.scope === "public"
        ? []
        : [
            {
              key: "assets/sample-1700000000000.webp",
              scope: "draft" as const,
              size: 20,
              contentType: "image/webp",
              uploadedAt: 1700000000000,
            },
          ];
    },
    async listOrphanAssets() {
      return [];
    },
    async deleteAsset(_principal, query) {
      return { deleted: true as const, key: query.key };
    },
    async rebuildAssetIndex() {
      return { scope: "draft" as const, count: 1, pages: 1 };
    },
    async getSettings() {
      return {
        revision: null,
        settings: {
          schemaVersion: 1 as const,
          image: {
            format: "webp" as const,
            quality: 75,
            maxLongEdgePx: 1200,
            allowLargerOutput: true,
          },
          video: {
            format: "mp4" as const,
            videoBitrateKbps: 2000,
            audioBitrateKbps: 32,
            maxEdgePx: 1200,
            maxFps: 60,
          },
          textlint: { rules: {} },
        },
      };
    },
    async updateSettings(_principal, input) {
      return { revision: "rev-settings-1", settings: input.settings };
    },
    async restoreVersion(_principal, input) {
      const found = discarded.get(input.id);
      if (!found || input.commit !== VERSION.commit || input.revision !== null) {
        throw new CmsApiHttpError(404, "NOT_FOUND", `No such version of '${input.id}'.`);
      }
      return found;
    },
  };

  return createCmsApiApp({
    hooks: {
      authenticate: async (c, next) => {
        c.set("principal", {
          actor: "web",
          email: "owner@example.com",
          aud: "test-aud",
        });
        await next();
      },
      enforceOrigin: async (_c, next) => {
        await next();
      },
      requireActor: () => async (_c, next) => {
        await next();
      },
      ...hookOverrides,
    },
    handlers,
  });
}

describe("@cms/api-contract Hono RPC client and contract", () => {
  it("performs typed RPC calls across health, session, and article endpoints", async () => {
    const app = createTestApiApp();
    const client = createCmsRpcClient("http://cms.local", {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init)),
    });

    const healthRes = await client.api.health.$get();
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get(CMS_API_VERSION_HEADER)).toBe(CMS_API_VERSION);
    expect(await healthRes.json()).toEqual({
      data: { status: "ok", apiVersion: CMS_API_VERSION },
    });

    const sessionRes = await client.api.session.$get();
    expect(sessionRes.status).toBe(200);
    expect(await sessionRes.json()).toEqual({
      data: { actor: "web", email: "owner@example.com", apiVersion: CMS_API_VERSION },
    });

    const getRes = await client.api.articles.item.$get({
      query: { id: "blog/sample.md" },
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.data.id).toBe("blog/sample.md");

    const syncStateRes = await client.api.articles["sync-state"].$get();
    expect(syncStateRes.status).toBe(200);
    expect(await syncStateRes.json()).toEqual({
      data: {
        mainVersion: "main-v1",
        drafts: { "blog/sample.md": "rev-1" },
      },
    });

    const backlinksRes = await client.api.articles.backlinks.$get({
      query: { id: "blog/sample.md" },
    });
    expect(backlinksRes.status).toBe(200);
    expect(await backlinksRes.json()).toEqual({ data: [] });

    const missingBacklinksRes = await client.api.articles.backlinks.$get({
      query: { id: "blog/missing.md" },
    });
    expect(missingBacklinksRes.status).toBe(404);

    const createRes = await client.api.articles.$post({
      json: { type: "blog", slug: "new-post", title: "New Post", tags: ["rpc"] },
    });
    expect(createRes.status).toBe(201);

    const patchRes = await client.api.articles.item.$patch({
      json: { id: "blog/sample.md", revision: "rev-1", title: "Updated" },
    });
    expect(patchRes.status).toBe(200);

    const publishRes = await client.api.articles.publish.$post({
      json: { id: "blog/sample.md", revision: "rev-2" },
    });
    expect(publishRes.status).toBe(200);

    const publicationCheckRes = await client.api.articles["publication-check"].$get({
      query: { id: "blog/sample.md" },
    });
    expect(publicationCheckRes.status).toBe(200);
    expect(await publicationCheckRes.json()).toEqual({
      data: {
        action: "publish",
        frontmatterIssues: [],
        referenceIssues: [],
        assetsToCopy: [],
        missingAssets: [],
      },
    });

    const deployStatusRes = await client.api.articles["deploy-status"].$get({
      query: { commitSha: "abc123" },
    });
    expect(deployStatusRes.status).toBe(200);
    expect(await deployStatusRes.json()).toEqual({
      data: { status: "unknown", runUrl: null },
    });

    const unpublishRes = await client.api.articles.unpublish.$post({
      json: { id: "blog/sample.md", revision: "rev-2" },
    });
    expect(unpublishRes.status).toBe(200);
    expect(await unpublishRes.json()).toEqual({
      data: { id: "blog/sample.md", status: "unpublished", commitSha: "def456" },
    });

    const discardRes = await client.api.articles.discard.$post({
      json: { id: "blog/sample.md", revision: "rev-2" },
    });
    expect(discardRes.status).toBe(200);

    const historyRes = await client.api.articles.history.$get({
      query: { id: "blog/sample.md" },
    });
    expect((await historyRes.json()).data[0]?.state).toBe("discarded");

    const versionsRes = await client.api.articles.history.versions.$get({
      query: { id: "blog/sample.md", lifecycle: LIFECYCLE_ID },
    });
    expect((await versionsRes.json()).data).toEqual([VERSION]);

    const versionRes = await client.api.articles.version.$get({
      query: { id: "blog/sample.md", commit: VERSION.commit },
    });
    expect((await versionRes.json()).data).toMatchObject({ ...VERSION, body: "Hello" });

    const invalidCommitRes = await client.api.articles.version.$get({
      query: { id: "blog/sample.md", commit: "not-an-oid" },
    });
    expect(invalidCommitRes.status).toBe(400);

    const restoreRes = await client.api.articles.restore.$post({
      json: { id: "blog/sample.md", revision: null, commit: VERSION.commit },
    });
    expect((await restoreRes.json()).data.body).toBe("Hello");

    const deleteRes = await client.api.articles.delete.$post({
      json: { id: "blog/sample.md", revision: "rev-2" },
    });
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({
      data: { id: "blog/sample.md", commitSha: "ghi789" },
    });
  });

  it("streams a private asset through the RPC client without breaking its types (ADR-069)", async () => {
    const app = createTestApiApp();
    const client = createCmsRpcClient("http://cms.local", {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init)),
    });

    const res = await client.api.assets.$get({
      query: { key: "assets/sample-1700000000000.webp" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("etag")).toBe('"rpc-etag"');
    expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(
      new TextEncoder().encode("RIFF----WEBPimage"),
    );

    const missing = await client.api.assets.$get({
      query: { key: "assets/missing-1700000000000.webp" },
    });
    expect(missing.status).toBe(404);
  });

  it("refuses removed articles when the actor check answers instead of throwing", async () => {
    const app = createTestApiApp({
      requireActor: (allowed) => async (c, next) => {
        if (!allowed.includes("cli")) {
          return c.text("forbidden", 403);
        }
        await next();
      },
    });

    expect((await app.request("http://cms.local/api/articles?removed=true")).status).toBe(403);
    expect((await app.request("http://cms.local/api/articles")).status).toBe(200);
  });

  it("rejects incompatible client API version header with 426 INCOMPATIBLE_API_VERSION", async () => {
    const app = createTestApiApp();
    const client = createCmsRpcClient("http://cms.local", {
      headers: { [CMS_CLIENT_API_VERSION_HEADER]: "999" },
      fetch: (input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init)),
    });

    const res = await client.api.health.$get();
    expect(res.status).toBe(426);
    const body = (await res.json()) as unknown as { error: { code: string } };
    expect(body.error.code).toBe("INCOMPATIBLE_API_VERSION");
  });

  it("returns INVALID_ARTICLE_ID for unsafe query IDs and VALIDATION_ERROR for mutually exclusive tags/clearTags", async () => {
    const app = createTestApiApp();

    const invalidIdRes = await app.request("http://cms.local/api/articles/item?id=../secret.md");
    expect(invalidIdRes.status).toBe(400);
    const invalidIdBody = (await invalidIdRes.json()) as { error: { code: string } };
    expect(invalidIdBody.error.code).toBe("INVALID_ARTICLE_ID");

    const mutualExclRes = await app.request("http://cms.local/api/articles/item", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "blog/sample.md",
        revision: "rev-1",
        tags: ["a"],
        clearTags: true,
      }),
    });
    expect(mutualExclRes.status).toBe(400);
    const mutualExclBody = (await mutualExclRes.json()) as { error: { code: string } };
    expect(mutualExclBody.error.code).toBe("VALIDATION_ERROR");

    const badJsonRes = await app.request("http://cms.local/api/articles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    expect(badJsonRes.status).toBe(400);
    const badJsonBody = (await badJsonRes.json()) as { error: { code: string } };
    expect(badJsonBody.error.code).toBe("VALIDATION_ERROR");
  });

  it("keeps @cms/api-contract/client free of server runtime imports", () => {
    const clientSource = readFileSync(resolve(import.meta.dirname, "../src/client.ts"), "utf8");
    expect(clientSource).toContain('import type { CmsApiAppType } from "./server"');
    expect(clientSource).not.toContain('from "void"');
    expect(clientSource).not.toContain('from "jose"');

    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      "@hono/zod-validator",
      "hono",
      "yaml",
      "zod",
    ]);
  });
});
