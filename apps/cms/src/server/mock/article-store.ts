import {
  type ArticleDocument,
  type ArticleListItem,
  type ArticleSummary,
  type ArticleSyncState,
  type ArticleVersion,
  buildNewArticle,
  cmsSettingsSchema,
  type CmsActorType,
  CmsApiHttpError,
  type CreateArticleInput,
  defaultCmsSettings,
  type DiscardDraftInput,
  type DiscardDraftResult,
  type DuplicateArticleInput,
  type GetArticleQuery,
  type GetHistoryQuery,
  type GetVersionQuery,
  type LifecycleSummary,
  type ListArticlesMeta,
  type ListArticlesQuery,
  type ListBacklinksQuery,
  type ListVersionsQuery,
  type PublishArticleInput,
  type PublishResult,
  type RestoreVersionInput,
  type SettingsDocument,
  type UpdateArticleInput,
  validateArticleId,
  type VersionSummary,
} from "@cms/api-contract/schemas";
import type { CmsApiHandlers, CmsApiPrincipal } from "@cms/api-contract/server";
import {
  applyUpdate,
  assertCreatable,
  assertRestorable,
  assertRestoreSlugAvailable,
  assertSavableFrontmatter,
  buildDuplicate,
  cloneDocument,
  findBacklinks,
  frontmatterForRestore,
  listPage,
  type NewArticle,
  newDraftDocument,
  noDraft,
  notFound,
  revisionConflict,
  statusFromMain,
  summaryFields,
  versionNotFound,
  versionToRestore,
} from "../articles";
import {
  assertPublishable,
  type MainArticleText,
  notOnMain,
  notPublished,
  preparePublication,
  prepareUnpublish,
} from "../publication";
import { createLifecycleId, lifecycleStartedAt } from "../github/ref-names";
import type { AssetUploadDeps } from "../r2/asset-upload";
import { createInMemoryAssetIndex, type AssetIndexStore } from "../r2/asset-manager";
import { createAssetStack } from "../r2/asset-stack";
import { referencedAssetKeys, type PublicStorage } from "../r2/publication-assets";

export { createInMemoryAssetIndex };

export interface MockArticleStoreOptions {
  /**
   * Where image uploads go (ADR-068) and downloads read from (ADR-069).
   * Without a bucket both answer 503, which is also what an unconfigured
   * deployment does.
   */
  assetUpload?: Pick<
    AssetUploadDeps,
    "bucket" | "reserveR2Write" | "releaseReservedBytes" | "now" | "randomSuffix" | "recordAsset"
  > & {
    /** Index backing for list/orphan/delete/rebuild (ADR-072); in-memory when omitted. */
    assetIndex?: AssetIndexStore;
    /** Public bucket and copy tracker for publishing (ADR-083, ADR-108); absent stays unconfigured. */
    publicStorage?: PublicStorage;
  };
}

interface MockLifecycle {
  lifecycleId: string;
  /** Oldest first. */
  versions: ArticleVersion[];
}

interface StoredMockArticle {
  draft?: ArticleDocument;
  main?: ArticleDocument;
  version: number;
  /** The editing lifecycle; present exactly when `draft` is. */
  lifecycle?: MockLifecycle;
}

let lastCommit = 0;

function nextCommitOid(): string {
  lastCommit += 1;
  return lastCommit.toString(16).padStart(40, "0");
}

function versionFrom(
  doc: ArticleDocument,
  actor: CmsActorType,
  restoredFrom: string | null = null,
): ArticleVersion {
  return {
    id: doc.id,
    commit: nextCommitOid(),
    committedDate: doc.updatedAt,
    actor,
    restoredFrom,
    frontmatterRaw: doc.frontmatterRaw,
    body: doc.body,
  };
}

function toVersionSummary({ commit, committedDate, actor, restoredFrom }: ArticleVersion) {
  return { commit, committedDate, actor, restoredFrom };
}

/** Records a saved draft as a version, opening a lifecycle the way GitHub does (ADR-055). */
function recordVersion(
  entry: StoredMockArticle,
  doc: ArticleDocument,
  actor: CmsActorType,
  restoredFrom: string | null = null,
) {
  if (!entry.lifecycle) {
    // GitHub's lifecycle commit sits on main, so an edited main article starts with main's text.
    entry.lifecycle = {
      lifecycleId: createLifecycleId(),
      versions: entry.main ? [versionFrom(entry.main, "web")] : [],
    };
  }
  entry.lifecycle.versions.push(versionFrom(doc, actor, restoredFrom));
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
    onMain: false,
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
    onMain: true,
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
    onMain: true,
    revision: makeRevision(aboutId, 1, false),
    updatedAt: "2026-11-30T09:00:00.000Z",
    updatedBy: "web",
    body: "# About\n\nSynthetic fixed-page fixture for Phase 0 API boundary verification.",
    frontmatterRaw: "title: About (Mock Page)\n",
    ref: "main",
  };

  return new Map<string, StoredMockArticle>([
    [
      blogDraftId,
      {
        draft: blogDraft,
        version: 1,
        lifecycle: {
          lifecycleId: "20261202T000000Z-seed01",
          versions: [versionFrom(blogDraft, "web")],
        },
      },
    ],
    [productId, { main: productMain, version: 1 }],
    [aboutId, { main: aboutMain, version: 1 }],
  ]);
}

/** A discarded new draft, so the removed-article list has something to show. */
function buildSeedHistory(): Map<string, MockLifecycle[]> {
  const id = "blog/discarded-idea.md";
  const doc: ArticleDocument = {
    id,
    type: "blog",
    slug: "discarded-idea",
    title: "Discarded Idea",
    tags: [],
    status: "draft",
    hasDraft: false,
    onMain: false,
    revision: "mockrev:discarded",
    updatedAt: "2026-11-28T10:00:00.000Z",
    updatedBy: "web",
    body: "An idea that was discarded and can be read from its history.\n",
    frontmatterRaw: "title: Discarded Idea\nslug: discarded-idea\nisPublish: false\n",
    ref: "draft",
  };
  return new Map([
    [id, [{ lifecycleId: "20261128T100000Z-seed02", versions: [versionFrom(doc, "web")] }]],
  ]);
}

export function createMockArticleHandlers(options: MockArticleStoreOptions = {}): CmsApiHandlers {
  const records = buildSeedRecords();
  /** Discarded lifecycles per article ID, oldest first. Kept after the record is gone. */
  const history = buildSeedHistory();
  let mainVersion = 1;
  // Synced settings (ADR-073): null revision until first saved, like the GitHub branch.
  let settingsState: SettingsDocument = { revision: null, settings: defaultCmsSettings() };
  let settingsVersion = 0;

  function removedDocuments(): ArticleDocument[] {
    return [...history]
      .filter(([id]) => !records.has(id))
      .flatMap(([id, lifecycles]) => {
        const latest = lifecycles.at(-1)?.versions.at(-1);
        const validated = validateArticleId(id);
        if (!latest || !validated.ok) {
          return [];
        }
        const fileName = id.split("/").at(-1) ?? id;
        return [
          {
            id,
            type: validated.type,
            ...summaryFields(latest.frontmatterRaw, fileName.replace(/\.md$/, "")),
            status: "draft" as const,
            hasDraft: false,
            onMain: false,
            revision: `mockrev:${id}:history`,
            updatedAt: latest.committedDate,
            updatedBy: latest.actor,
            body: latest.body,
            frontmatterRaw: latest.frontmatterRaw,
            ref: "draft" as const,
          },
        ];
      });
  }

  function lifecyclesOf(id: string): MockLifecycle[] {
    const editing = records.get(id)?.lifecycle;
    return [...(history.get(id) ?? []), ...(editing ? [editing] : [])];
  }

  function findVersion({ id, commit }: GetVersionQuery): ArticleVersion {
    const version = lifecyclesOf(id)
      .flatMap((lifecycle) => lifecycle.versions)
      .find((item) => item.commit === commit);
    if (!version) {
      throw versionNotFound(id);
    }
    return version;
  }

  function currentDocuments(): ArticleDocument[] {
    return Array.from(records.values())
      .map((entry) => entry.draft ?? entry.main)
      .filter((doc): doc is ArticleDocument => doc !== undefined);
  }

  function mainArticleTexts(): MainArticleText[] {
    return Array.from(records.values()).flatMap((entry) =>
      entry.main
        ? [
            {
              id: entry.main.id,
              type: entry.main.type,
              frontmatterRaw: entry.main.frontmatterRaw,
              body: entry.main.body,
            },
          ]
        : [],
    );
  }

  /** Main and draft texts alike, since a new slug must be free in both. */
  function allDocuments(): ArticleDocument[] {
    return Array.from(records.values())
      .flatMap((entry) => [entry.draft, entry.main])
      .filter((doc): doc is ArticleDocument => doc !== undefined);
  }

  function createDraft(principal: CmsApiPrincipal, article: NewArticle): ArticleDocument {
    const doc = newDraftDocument(article, {
      revision: makeRevision(article.id, 1, true),
      updatedAt: new Date().toISOString(),
      updatedBy: principal.actor,
    });

    const entry: StoredMockArticle = { draft: doc, version: 1 };
    recordVersion(entry, doc, principal.actor);
    records.set(article.id, entry);
    return cloneDocument(doc);
  }

  const { uploadAsset, getAsset, assetManager, planPublicationAssets, copyPublicationAssets } =
    createAssetStack({
      bucket: options.assetUpload?.bucket,
      publicStorage: options.assetUpload?.publicStorage,
      reserveR2Write: options.assetUpload?.reserveR2Write,
      releaseReservedBytes: options.assetUpload?.releaseReservedBytes,
      recordAsset: options.assetUpload?.recordAsset,
      assetIndex: options.assetUpload?.assetIndex,
      now: options.assetUpload?.now,
      randomSuffix: options.assetUpload?.randomSuffix,
      loadArticleFrontmatterRaw: async (articleId) => {
        const entry = records.get(articleId);
        return entry?.draft?.frontmatterRaw ?? entry?.main?.frontmatterRaw ?? null;
      },
      loadAllArticles: async () => allDocuments(),
    });

  return {
    async listArticles(
      _principal: CmsApiPrincipal,
      query: ListArticlesQuery,
    ): Promise<{ items: ArticleListItem[]; meta: ListArticlesMeta }> {
      if (query.removed) {
        return listPage(removedDocuments(), { ...query, status: undefined, tag: undefined });
      }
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
      const id = assertCreatable(allDocuments(), input);

      return createDraft(principal, {
        id,
        type: input.type,
        slug: input.slug,
        ...buildNewArticle(input),
      });
    },

    async duplicateArticle(
      principal: CmsApiPrincipal,
      input: DuplicateArticleInput,
    ): Promise<ArticleDocument> {
      const entry = records.get(input.id);

      return createDraft(
        principal,
        buildDuplicate(allDocuments(), entry?.draft ?? entry?.main, input),
      );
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
      recordVersion(entry, updated, principal.actor);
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

      const lifecycle = entry.lifecycle ?? {
        lifecycleId: createLifecycleId(),
        versions: [versionFrom(entry.draft, entry.draft.updatedBy)],
      };
      history.set(input.id, [...(history.get(input.id) ?? []), lifecycle]);
      delete entry.lifecycle;
      delete entry.draft;
      if (!entry.main) {
        records.delete(input.id);
      }
      return {
        id: input.id,
        lifecycleId: lifecycle.lifecycleId,
        article: entry.main ? cloneDocument(entry.main) : null,
      };
    },

    async listHistory(
      _principal: CmsApiPrincipal,
      query: GetHistoryQuery,
    ): Promise<LifecycleSummary[]> {
      const editing = records.get(query.id)?.lifecycle;
      const discarded = (history.get(query.id) ?? [])
        .map(({ lifecycleId }): LifecycleSummary => ({
          lifecycleId,
          state: "discarded",
          startedAt: lifecycleStartedAt(lifecycleId),
        }))
        .reverse();
      if (!editing) {
        return discarded;
      }
      return [
        {
          lifecycleId: editing.lifecycleId,
          state: "editing",
          startedAt: lifecycleStartedAt(editing.lifecycleId),
        },
        ...discarded,
      ];
    },

    async listVersions(
      _principal: CmsApiPrincipal,
      query: ListVersionsQuery,
    ): Promise<VersionSummary[]> {
      const lifecycle =
        query.lifecycle === undefined
          ? records.get(query.id)?.lifecycle
          : history.get(query.id)?.find((item) => item.lifecycleId === query.lifecycle);
      if (!lifecycle) {
        throw versionNotFound(query.id);
      }
      return lifecycle.versions.map(toVersionSummary).reverse();
    },

    async getVersion(_principal: CmsApiPrincipal, query: GetVersionQuery): Promise<ArticleVersion> {
      return { ...findVersion(query) };
    },

    async restoreVersion(
      principal: CmsApiPrincipal,
      input: RestoreVersionInput,
    ): Promise<ArticleDocument> {
      const version = findVersion(input);
      const entry = records.get(input.id) ?? { version: 0 };
      const current = entry.draft ?? entry.main;
      assertRestorable(input.id, current, input.revision);
      const { frontmatterRaw, body, commit } = versionToRestore(version, current);
      if (current?.frontmatterRaw === frontmatterRaw && current.body === body) {
        return cloneDocument(current);
      }

      const validated = validateArticleId(input.id);
      if (!validated.ok) {
        throw notFound(input.id);
      }
      const fileName = input.id.split("/").at(-1) ?? input.id;
      const fallbackSlug = fileName.replace(/\.md$/, "");
      // A removed article is created again, so its slug must still be free (#127).
      if (!current) {
        assertRestoreSlugAvailable(
          allDocuments(),
          validated.type,
          summaryFields(frontmatterRaw, fallbackSlug).slug,
        );
      }

      // Without main there is no published text to inherit a slug lock from,
      // so the restored draft is checked as a new article, not as an edit
      // of the current draft, whose publishedOnce may be the thing removed.
      const previous = entry.main !== undefined ? current : undefined;
      assertSavableFrontmatter(validated.type, frontmatterRaw, previous);
      const restoredFrontmatterRaw = frontmatterForRestore(
        validated.type,
        frontmatterRaw,
        fallbackSlug,
        entry.main !== undefined,
      );
      if (restoredFrontmatterRaw !== frontmatterRaw) {
        assertSavableFrontmatter(validated.type, restoredFrontmatterRaw, previous);
      }

      const nextVersion = entry.version + 1;
      const restored: ArticleDocument = {
        id: input.id,
        type: validated.type,
        ...summaryFields(restoredFrontmatterRaw, fallbackSlug),
        status: current?.status ?? "draft",
        hasDraft: true,
        onMain: entry.main !== undefined,
        revision: makeRevision(input.id, nextVersion, true),
        updatedAt: new Date().toISOString(),
        updatedBy: principal.actor,
        body,
        frontmatterRaw: restoredFrontmatterRaw,
        ref: "draft",
      };

      entry.version = nextVersion;
      entry.draft = restored;
      recordVersion(entry, restored, principal.actor, commit);
      records.set(input.id, entry);
      return cloneDocument(restored);
    },

    async publishArticle(
      principal: CmsApiPrincipal,
      input: PublishArticleInput,
    ): Promise<PublishResult> {
      const entry = records.get(input.id);
      const current = entry?.draft ?? entry?.main;
      if (!entry || !current) {
        throw notFound(input.id);
      }
      if (current.revision !== input.revision) {
        throw revisionConflict(input.id);
      }

      // The same transition and validation as the GitHub store (ADR-082), so
      // the mock cannot publish an article main would refuse.
      const preparation = preparePublication({
        id: input.id,
        type: current.type,
        frontmatterRaw: current.frontmatterRaw,
        body: current.body,
        mainFrontmatterRaw: entry.main?.frontmatterRaw,
        mainArticles: mainArticleTexts(),
        now: new Date(),
      });
      assertPublishable(preparation);

      // The same copy as the GitHub store, before main changes (ADR-083).
      const { assertStillProtected } = await copyPublicationAssets(
        referencedAssetKeys({
          id: input.id,
          body: current.body,
          frontmatterRaw: preparation.frontmatterRaw,
        }),
      );

      assertStillProtected();
      const nextVersion = entry.version + 1;
      const publishedDoc: ArticleDocument = {
        ...current,
        status: preparation.action === "page" ? current.status : "published",
        hasDraft: false,
        onMain: true,
        revision: makeRevision(input.id, nextVersion, false),
        updatedAt: new Date().toISOString(),
        updatedBy: principal.actor,
        ref: "main",
        frontmatterRaw: preparation.frontmatterRaw,
      };

      mainVersion += 1;
      entry.version = nextVersion;
      entry.main = publishedDoc;
      if (entry.lifecycle) {
        history.set(input.id, [...(history.get(input.id) ?? []), entry.lifecycle]);
      }
      delete entry.lifecycle;
      delete entry.draft;

      return {
        id: input.id,
        status: "published",
        publishedAt: preparation.timestamp,
        commitSha: `mocksha-${nextVersion.toString(16).padStart(8, "0")}`,
      };
    },

    async getPublicationCheck(_principal: CmsApiPrincipal, query: { id: string }) {
      const entry = records.get(query.id);
      const current = entry?.draft ?? entry?.main;
      if (!entry || !current) {
        throw notFound(query.id);
      }
      const preparation = preparePublication({
        id: query.id,
        type: current.type,
        frontmatterRaw: current.frontmatterRaw,
        body: current.body,
        mainFrontmatterRaw: entry.main?.frontmatterRaw,
        mainArticles: mainArticleTexts(),
        now: new Date(),
      });
      const plan = await planPublicationAssets(
        referencedAssetKeys({
          id: query.id,
          body: current.body,
          frontmatterRaw: preparation.frontmatterRaw,
        }),
      );
      return {
        action: preparation.action,
        frontmatterIssues: preparation.frontmatterIssues,
        referenceIssues: preparation.referenceIssues,
        assetsToCopy: plan.assetsToCopy,
        missingAssets: plan.missingAssets,
      };
    },

    async getDeployStatus() {
      // The mock store has no GitHub to read runs from, so the state stays unknown.
      return { status: "unknown" as const, runUrl: null };
    },

    async unpublishArticle(principal: CmsApiPrincipal, input: { id: string; revision: string }) {
      const entry = records.get(input.id);
      const current = entry?.draft ?? entry?.main;
      if (!entry || !current) {
        throw notFound(input.id);
      }
      if (!entry.main || statusFromMain(entry.main.frontmatterRaw) !== "published") {
        throw notPublished(input.id);
      }
      if (current.revision !== input.revision) {
        throw revisionConflict(input.id);
      }

      const nextVersion = entry.version + 1;
      const transitioned = prepareUnpublish(entry.main.frontmatterRaw, new Date());
      entry.version = nextVersion;
      entry.main = {
        ...entry.main,
        ...summaryFields(transitioned, entry.main.slug),
        status: "unpublished",
        revision: makeRevision(input.id, nextVersion, false),
        updatedAt: new Date().toISOString(),
        updatedBy: principal.actor,
        frontmatterRaw: transitioned,
      };
      if (entry.draft) {
        entry.draft = { ...entry.draft, status: "unpublished" };
      }
      mainVersion += 1;

      return {
        id: input.id,
        status: "unpublished" as const,
        commitSha: `mocksha-${nextVersion.toString(16).padStart(8, "0")}`,
      };
    },

    async deleteArticle(_principal: CmsApiPrincipal, input: { id: string; revision: string }) {
      const entry = records.get(input.id);
      const current = entry?.draft ?? entry?.main;
      if (!entry || !current) {
        throw notFound(input.id);
      }
      if (!entry.main) {
        throw notOnMain(input.id);
      }
      if (current.revision !== input.revision) {
        throw revisionConflict(input.id);
      }

      const nextVersion = entry.version + 1;
      // Keep the deleted text in history, as the GitHub store's history ref
      // does, so the removed list and restore work the same way (ADR-082).
      const lifecycle = entry.draft
        ? (entry.lifecycle ?? {
            lifecycleId: createLifecycleId(),
            versions: [versionFrom(entry.draft, entry.draft.updatedBy)],
          })
        : {
            lifecycleId: createLifecycleId(),
            versions: [versionFrom(entry.main, "web")],
          };
      history.set(input.id, [...(history.get(input.id) ?? []), lifecycle]);
      records.delete(input.id);
      mainVersion += 1;

      return {
        id: input.id,
        commitSha: `mocksha-${nextVersion.toString(16).padStart(8, "0")}`,
      };
    },

    async uploadAsset(_principal: CmsApiPrincipal, input) {
      return uploadAsset(input);
    },

    async getAsset(_principal: CmsApiPrincipal, query) {
      return getAsset(query);
    },

    async listAssets(_principal: CmsApiPrincipal, query) {
      return assetManager.listAssets(query);
    },

    async listOrphanAssets(_principal: CmsApiPrincipal) {
      return assetManager.listOrphanAssets();
    },

    async deleteAsset(_principal: CmsApiPrincipal, query) {
      return assetManager.deleteAsset(query);
    },

    async rebuildAssetIndex(_principal: CmsApiPrincipal) {
      return assetManager.rebuildAssetIndex();
    },

    async getSettings(_principal: CmsApiPrincipal): Promise<SettingsDocument> {
      return {
        revision: settingsState.revision,
        settings: JSON.parse(
          JSON.stringify(settingsState.settings),
        ) as SettingsDocument["settings"],
      };
    },

    async updateSettings(
      _principal: CmsApiPrincipal,
      input: { revision: string | null; settings: SettingsDocument["settings"] },
    ): Promise<SettingsDocument> {
      const parsed = cmsSettingsSchema.safeParse(input?.settings);
      if (!parsed.success) {
        throw new CmsApiHttpError(400, "VALIDATION_ERROR", "Settings do not match the schema.", {
          hint: "Check the request parameters and payload schema.",
        });
      }
      if (input.revision !== settingsState.revision) {
        throw new CmsApiHttpError(
          409,
          "REVISION_CONFLICT",
          "Settings were changed on another device.",
          {
            hint: "Reload the latest settings before saving again.",
            details: {
              latest: {
                revision: settingsState.revision,
                settings: JSON.parse(JSON.stringify(settingsState.settings)),
              },
            },
          },
        );
      }
      settingsVersion += 1;
      settingsState = {
        revision: `mock-settings:v${settingsVersion}`,
        settings: JSON.parse(JSON.stringify(parsed.data)) as SettingsDocument["settings"],
      };
      return {
        revision: settingsState.revision,
        settings: JSON.parse(
          JSON.stringify(settingsState.settings),
        ) as SettingsDocument["settings"],
      };
    },
  };
}
