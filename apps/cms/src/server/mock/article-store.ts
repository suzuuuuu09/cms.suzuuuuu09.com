import {
  type ArticleDocument,
  type ArticleSummary,
  type ArticleSyncState,
  buildNewArticle,
  CmsApiHttpError,
  type CreateArticleInput,
  type DiscardDraftInput,
  type DiscardDraftResult,
  editFrontmatterField,
  type GetArticleQuery,
  type ListArticlesMeta,
  type ListArticlesQuery,
  type ListBacklinksQuery,
  type PublishArticleInput,
  type PublishResult,
  readFrontmatter,
  type UpdateArticleInput,
} from "@cms/api-contract/schemas";
import type { CmsApiHandlers, CmsApiPrincipal } from "@cms/api-contract/server";
import {
  applyUpdate,
  assertCreatable,
  cloneDocument,
  findBacklinks,
  listPage,
  noDraft,
  notFound,
  revisionConflict,
  summaryFields,
} from "../articles";
import { createLifecycleId } from "../github/ref-names";

interface StoredMockArticle {
  draft?: ArticleDocument;
  main?: ArticleDocument;
  version: number;
}

function makeRevision(id: string, version: number, hasDraft: boolean): string {
  return `mockrev:${id}:v${version}:${hasDraft ? "draft" : "main"}`;
}

function buildSeedRecords(): Map<string, StoredMockArticle> {
  const blogDraftId = "blog/phase0-hello-world.md";
  const blogDraft: ArticleDocument = {
    id: blogDraftId,
    type: "blog",
    slug: "phase0-hello-world",
    title: "Phase 0 Sandbox Draft",
    tags: ["cms", "phase0"],
    status: "draft",
    hasDraft: true,
    revision: makeRevision(blogDraftId, 1, true),
    updatedAt: "2026-12-02T00:00:00.000Z",
    updatedBy: "web",
    body: "# Phase 0 Sandbox Draft\n\nThis mock draft validates Hono RPC, JWT auth boundaries, and optimistic revisions.",
    frontmatterRaw: [
      "title: Phase 0 Sandbox Draft",
      "slug: phase0-hello-world",
      "tags:",
      "  - cms",
      "  - phase0",
      "isPublish: false",
      "customUnknownField: preserved-in-mock",
      "",
    ].join("\n"),
    ref: "draft",
  };

  const productId = "product/sample-project.md";
  const productMain: ArticleDocument = {
    id: productId,
    type: "product",
    slug: "sample-project",
    title: "Sample Portfolio Product",
    tags: ["typescript", "workers"],
    status: "published",
    hasDraft: false,
    revision: makeRevision(productId, 1, false),
    updatedAt: "2026-12-01T12:00:00.000Z",
    updatedBy: "web",
    body: "# Sample Portfolio Product\n\nSynthetic Phase 0 fixture entry representing a published product.",
    frontmatterRaw: [
      "title: Sample Portfolio Product",
      "slug: sample-project",
      "tags:",
      "  - typescript",
      "  - workers",
      "isPublish: true",
      "publishDate: 2026-12-01",
      "publishedOnce: true",
      "",
    ].join("\n"),
    ref: "main",
  };

  const aboutId = "about.md";
  const aboutMain: ArticleDocument = {
    id: aboutId,
    type: "page",
    slug: "about",
    title: "About (Mock Page)",
    tags: [],
    status: "published",
    hasDraft: false,
    revision: makeRevision(aboutId, 1, false),
    updatedAt: "2026-11-30T09:00:00.000Z",
    updatedBy: "web",
    body: "# About\n\nSynthetic fixed-page fixture for Phase 0 API boundary verification.",
    frontmatterRaw: "title: About (Mock Page)\n",
    ref: "main",
  };

  return new Map<string, StoredMockArticle>([
    [blogDraftId, { draft: blogDraft, version: 1 }],
    [productId, { main: productMain, version: 1 }],
    [aboutId, { main: aboutMain, version: 1 }],
  ]);
}

export function createMockArticleHandlers(): CmsApiHandlers {
  const records = buildSeedRecords();
  let mainVersion = 1;

  function currentDocuments(): ArticleDocument[] {
    return Array.from(records.values())
      .map((entry) => entry.draft ?? entry.main)
      .filter((doc): doc is ArticleDocument => doc !== undefined);
  }

  return {
    async listArticles(
      _principal: CmsApiPrincipal,
      query: ListArticlesQuery,
    ): Promise<{ items: ArticleSummary[]; meta: ListArticlesMeta }> {
      return listPage(currentDocuments(), query);
    },

    async getSyncState(): Promise<ArticleSyncState> {
      const drafts: Record<string, string> = {};
      for (const [id, entry] of records.entries()) {
        if (entry.draft) {
          drafts[id] = entry.draft.revision;
        }
      }
      return { mainVersion: `mockmain:v${mainVersion}`, drafts };
    },

    async getArticle(
      _principal: CmsApiPrincipal,
      query: GetArticleQuery,
    ): Promise<ArticleDocument> {
      const entry = records.get(query.id);
      if (!entry) {
        throw notFound(query.id);
      }

      if (query.ref === "main") {
        if (!entry.main) {
          throw new CmsApiHttpError(
            404,
            "NOT_FOUND",
            `Article '${query.id}' does not exist on main yet.`,
          );
        }
        return cloneDocument(entry.main);
      }

      const active = entry.draft ?? entry.main;
      if (!active) {
        throw notFound(query.id);
      }
      return cloneDocument(active);
    },

    async listBacklinks(
      _principal: CmsApiPrincipal,
      query: ListBacklinksQuery,
    ): Promise<ArticleSummary[]> {
      const entry = records.get(query.id);
      const target = entry?.draft ?? entry?.main;
      if (!target) {
        throw notFound(query.id);
      }

      return findBacklinks(currentDocuments(), target);
    },

    async createArticle(
      principal: CmsApiPrincipal,
      input: CreateArticleInput,
    ): Promise<ArticleDocument> {
      const existing = Array.from(records.values())
        .flatMap((entry) => [entry.draft, entry.main])
        .filter((doc): doc is ArticleDocument => doc !== undefined);
      const id = assertCreatable(existing, input);

      const { frontmatterRaw, body } = buildNewArticle(input);
      const doc: ArticleDocument = {
        id,
        type: input.type,
        // Title stays blank rather than filled with the slug, so the missing title stays visible.
        ...summaryFields(frontmatterRaw, input.slug),
        status: "draft",
        hasDraft: true,
        revision: makeRevision(id, 1, true),
        updatedAt: new Date().toISOString(),
        updatedBy: principal.actor,
        body,
        frontmatterRaw,
        ref: "draft",
      };

      records.set(id, { draft: doc, version: 1 });
      return cloneDocument(doc);
    },

    async updateArticle(
      principal: CmsApiPrincipal,
      input: UpdateArticleInput,
    ): Promise<ArticleDocument> {
      const entry = records.get(input.id);
      const current = entry?.draft ?? entry?.main;
      if (!entry || !current) {
        throw notFound(input.id);
      }

      if (current.revision !== input.revision) {
        throw revisionConflict(input.id);
      }

      const next = applyUpdate(current, input);
      if (next.frontmatterRaw === current.frontmatterRaw && next.body === current.body) {
        return cloneDocument(current);
      }

      const nextVersion = entry.version + 1;

      const updated: ArticleDocument = {
        ...current,
        ...summaryFields(next.frontmatterRaw, current.slug),
        ...next,
        hasDraft: true,
        revision: makeRevision(input.id, nextVersion, true),
        updatedAt: new Date().toISOString(),
        updatedBy: principal.actor,
        ref: "draft",
      };

      entry.version = nextVersion;
      entry.draft = updated;
      return cloneDocument(updated);
    },

    async discardDraft(
      _principal: CmsApiPrincipal,
      input: DiscardDraftInput,
    ): Promise<DiscardDraftResult> {
      const entry = records.get(input.id);
      const current = entry?.draft ?? entry?.main;
      if (!entry || !current) {
        throw notFound(input.id);
      }
      if (!entry.draft) {
        throw noDraft(input.id);
      }
      if (current.revision !== input.revision) {
        throw revisionConflict(input.id);
      }

      // shortcut: the mock keeps no history refs; add them when the history screen (ADR-061 PR 2) needs a mock.
      delete entry.draft;
      if (!entry.main) {
        records.delete(input.id);
      }
      return {
        id: input.id,
        lifecycleId: createLifecycleId(),
        article: entry.main ? cloneDocument(entry.main) : null,
      };
    },

    async publishArticle(
      principal: CmsApiPrincipal,
      input: PublishArticleInput,
    ): Promise<PublishResult> {
      const entry = records.get(input.id);
      if (!entry) {
        throw new CmsApiHttpError(404, "NOT_FOUND", `Article '${input.id}' was not found.`);
      }

      const current = entry.draft ?? entry.main;
      if (!current) {
        throw new CmsApiHttpError(404, "NOT_FOUND", `Article '${input.id}' was not found.`);
      }

      if (current.revision !== input.revision) {
        throw new CmsApiHttpError(
          409,
          "REVISION_CONFLICT",
          `Revision mismatch while publishing '${input.id}'.`,
          { hint: "Reload the latest draft revision before publishing." },
        );
      }

      const nextVersion = entry.version + 1;
      const now = new Date().toISOString();

      const read = readFrontmatter(current.frontmatterRaw);
      const publishDate = read.ok ? read.fields.publishDate : undefined;
      let publishedRaw = editFrontmatterField(current.frontmatterRaw, "isPublish", true);
      publishedRaw = editFrontmatterField(publishedRaw, "publishedOnce", true);
      if (typeof publishDate !== "string") {
        publishedRaw = editFrontmatterField(publishedRaw, "publishDate", now.slice(0, 10));
      }

      const publishedDoc: ArticleDocument = {
        ...current,
        status: "published",
        hasDraft: false,
        revision: makeRevision(input.id, nextVersion, false),
        updatedAt: now,
        updatedBy: principal.actor,
        ref: "main",
        frontmatterRaw: publishedRaw,
      };

      mainVersion += 1;
      entry.version = nextVersion;
      entry.main = publishedDoc;
      delete entry.draft;

      return {
        id: input.id,
        status: "published",
        publishedAt: now,
        commitSha: `mocksha-${nextVersion.toString(16).padStart(8, "0")}`,
      };
    },
  };
}
