import {
  type ArticleDocument,
  type ArticleSummary,
  buildNewArticle,
  checkDraftFrontmatter,
  CmsApiHttpError,
  compareByRecentUpdate,
  type CreateArticleInput,
  editFrontmatterField,
  findCreateConflict,
  type GetArticleQuery,
  type ListArticlesMeta,
  type ListArticlesQuery,
  type ListBacklinksQuery,
  findReferencedPaths,
  publicPathOf,
  matchesArticleFilter,
  type PublishArticleInput,
  type PublishResult,
  readFrontmatter,
  type UpdateArticleInput,
} from "@cms/api-contract/schemas";
import type { CmsApiHandlers, CmsApiPrincipal } from "@cms/api-contract/server";

interface StoredMockArticle {
  draft?: ArticleDocument;
  main?: ArticleDocument;
  version: number;
}

function makeRevision(id: string, version: number, hasDraft: boolean): string {
  return `mockrev:${id}:v${version}:${hasDraft ? "draft" : "main"}`;
}

function cloneDocument(doc: ArticleDocument): ArticleDocument {
  return {
    ...doc,
    tags: [...doc.tags],
  };
}

// The list shows what the YAML says, so a YAML-only edit is reflected there too.
function summaryFields(frontmatterRaw: string, fallbackSlug: string) {
  const read = readFrontmatter(frontmatterRaw);
  const fields = read.ok ? read.fields : {};
  return {
    title: typeof fields.title === "string" ? fields.title : "",
    slug: typeof fields.slug === "string" ? fields.slug : fallbackSlug,
    tags: Array.isArray(fields.tags) ? fields.tags.filter((t) => typeof t === "string") : [],
  };
}

function toSummary(doc: ArticleDocument): ArticleSummary {
  return {
    id: doc.id,
    type: doc.type,
    slug: doc.slug,
    title: doc.title,
    tags: [...doc.tags],
    status: doc.status,
    hasDraft: doc.hasDraft,
    revision: doc.revision,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
  };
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

  return {
    async listArticles(
      _principal: CmsApiPrincipal,
      query: ListArticlesQuery,
    ): Promise<{
      items: ArticleSummary[];
      meta: ListArticlesMeta;
    }> {
      const all = Array.from(records.values())
        .map((entry) => entry.draft ?? entry.main)
        .filter((doc): doc is ArticleDocument => doc !== undefined)
        .filter((doc) => matchesArticleFilter(doc, query))
        .sort(compareByRecentUpdate);

      const offset = query.cursor ? Math.max(0, Number.parseInt(query.cursor, 10) || 0) : 0;
      const sliced = all.slice(offset, offset + query.limit).map(toSummary);
      const nextOffset = offset + sliced.length;

      return {
        items: sliced,
        meta: {
          total: all.length,
          nextCursor: nextOffset < all.length ? String(nextOffset) : null,
        },
      };
    },

    async getArticle(
      _principal: CmsApiPrincipal,
      query: GetArticleQuery,
    ): Promise<ArticleDocument> {
      const entry = records.get(query.id);
      if (!entry) {
        throw new CmsApiHttpError(404, "NOT_FOUND", `Article '${query.id}' was not found.`);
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
        throw new CmsApiHttpError(404, "NOT_FOUND", `Article '${query.id}' was not found.`);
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
        throw new CmsApiHttpError(404, "NOT_FOUND", `Article '${query.id}' was not found.`);
      }

      const targetPath = publicPathOf(target);
      if (!targetPath) {
        return [];
      }

      // ponytail: scans every body per request; Phase 3 needs an index or cache against GitHub.
      return Array.from(records.values())
        .map((other) => other.draft ?? other.main)
        .filter((doc): doc is ArticleDocument => doc !== undefined && doc.id !== target.id)
        .filter((doc) => findReferencedPaths(doc.body).has(targetPath))
        .sort(compareByRecentUpdate)
        .map(toSummary);
    },

    async createArticle(
      principal: CmsApiPrincipal,
      input: CreateArticleInput,
    ): Promise<ArticleDocument> {
      const id = `${input.type}/${input.slug}.md`;
      const existing = Array.from(records.values())
        .flatMap((entry) => [entry.draft, entry.main])
        .filter((doc): doc is ArticleDocument => doc !== undefined);

      const conflict = findCreateConflict(existing, input.type, input.slug);
      if (conflict === "slug-in-use") {
        throw new CmsApiHttpError(
          409,
          "SLUG_ALREADY_USED",
          `Slug '${input.slug}' is already used in ${input.type}.`,
          { hint: "Choose a different slug." },
        );
      }
      if (conflict === "file-exists") {
        throw new CmsApiHttpError(
          409,
          "ARTICLE_ALREADY_EXISTS",
          `Article '${id}' already exists.`,
          { hint: "Choose a different slug or open the existing article." },
        );
      }

      const now = new Date().toISOString();
      const { frontmatterRaw, body } = buildNewArticle(input);
      const doc: ArticleDocument = {
        id,
        type: input.type,
        // Title stays blank rather than filled with the slug, so the missing title stays visible.
        ...summaryFields(frontmatterRaw, input.slug),
        status: "draft",
        hasDraft: true,
        revision: makeRevision(id, 1, true),
        updatedAt: now,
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
          `Revision mismatch for '${input.id}'.`,
          { hint: "Fetch the latest article revision and merge changes before saving." },
        );
      }

      let nextRaw = input.frontmatterRaw ?? current.frontmatterRaw;
      if (input.title !== undefined) {
        nextRaw = editFrontmatterField(nextRaw, "title", input.title);
      }
      if (input.slug !== undefined) {
        nextRaw = editFrontmatterField(nextRaw, "slug", input.slug);
      }
      if (input.tags !== undefined || input.clearTags) {
        nextRaw = editFrontmatterField(nextRaw, "tags", input.clearTags ? null : input.tags);
      }

      const issues = checkDraftFrontmatter(current.type, nextRaw, current.frontmatterRaw);
      if (issues.length > 0) {
        throw new CmsApiHttpError(422, "INVALID_FRONTMATTER", "Frontmatter cannot be saved.", {
          hint: "Fix the listed fields and save again.",
          details: { issues },
        });
      }

      const nextVersion = entry.version + 1;
      const nextBody = input.body !== undefined ? input.body : current.body;
      const nextRevision = makeRevision(input.id, nextVersion, true);
      const now = new Date().toISOString();

      const updated: ArticleDocument = {
        ...current,
        ...summaryFields(nextRaw, current.slug),
        body: nextBody,
        hasDraft: true,
        revision: nextRevision,
        updatedAt: now,
        updatedBy: principal.actor,
        ref: "draft",
        frontmatterRaw: nextRaw,
      };

      entry.version = nextVersion;
      entry.draft = updated;
      return cloneDocument(updated);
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
