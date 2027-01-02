import {
  type ArticleDocument,
  type ArticleListItem,
  type ArticleSummary,
  type ArticleSyncState,
  type ArticleVersion,
  buildNewArticle,
  CmsApiHttpError,
  type CreateArticleInput,
  type DeleteArticleInput,
  type DeleteArticleResult,
  type DeployStatusResult,
  type DiscardDraftInput,
  type DiscardDraftResult,
  type DuplicateArticleInput,
  type GetArticleQuery,
  type GetAssetQuery,
  type GetDeployStatusQuery,
  type GetHistoryQuery,
  type GetPublicationCheckQuery,
  type GetVersionQuery,
  type LifecycleSummary,
  type ListArticlesMeta,
  type ListArticlesQuery,
  type ListBacklinksQuery,
  type ListVersionsQuery,
  type PublicationCheckResult,
  type PublishArticleInput,
  type PublishResult,
  readFrontmatter,
  type RestoreVersionInput,
  type UnpublishArticleInput,
  type UnpublishResult,
  type UpdateArticleInput,
  validateArticleId,
  type VersionSummary,
} from "@cms/api-contract/schemas";
import type { CmsApiHandlers, CmsApiPrincipal, UploadAssetInput } from "@cms/api-contract/server";
import {
  applyUpdate,
  assertCreatable,
  assertRestorable,
  assertRestoreSlugAvailable,
  assertSavableFrontmatter,
  buildDuplicate,
  findBacklinks,
  frontmatterForRestore,
  joinArticleFile,
  listPage,
  listRemovedPage,
  type NewArticle,
  newDraftDocument,
  noDraft,
  notFound,
  revisionConflict,
  splitArticleFile,
  statusFromMain,
  summaryFields,
} from "../articles";
import { type DraftEdit, type DraftRecord, type DraftStore, MAIN_REF } from "../draft-store";
import {
  assertPublishable,
  deployStatusFromRuns,
  type MainArticleText,
  notOnMain,
  notPublished,
  preparePublication,
  prepareUnpublish,
} from "../publication";
import type { AssetIndexStore } from "../r2/asset-manager";
import type { AssetUploadDeps } from "../r2/asset-upload";
import { createAssetStack } from "../r2/asset-stack";
import { referencedAssetKeys, type PublicStorage } from "../r2/publication-assets";
import { contentCommitMessage, createGitHubDraftStore } from "./draft-store";
import { type ArticleFile, GitHubError, type GitHubGateway } from "./gateway";
import { createGitHubSettingsStore } from "./settings-store";

interface StoredArticle {
  main?: { doc: ArticleDocument; commitOid: string; text: string };
  draft?: { doc: ArticleDocument; record: DraftRecord };
}

export interface GitHubArticleStoreOptions {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  assertWritable?: () => Promise<void>;
  assetUpload?: Pick<
    AssetUploadDeps,
    "bucket" | "reserveR2Write" | "releaseReservedBytes" | "recordAsset" | "randomSuffix"
  > & {
    assetIndex?: AssetIndexStore;
    publicStorage?: PublicStorage;
  };
}

function mainRevision(blobOid: string) {
  return `v1:m:${blobOid}`;
}

// ponytail: main articles are dated by their frontmatter, not their last commit;
// asking GitHub for each file's history costs a query per article.
function mainUpdatedAt(frontmatterRaw: string, fallback: string): string {
  const read = readFrontmatter(frontmatterRaw);
  const fields = read.ok ? read.fields : {};
  const date = fields.updateDate || fields.publishDate;
  const parsed = typeof date === "string" ? new Date(date) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : fallback;
}

type FileMetadata = Pick<
  ArticleDocument,
  "status" | "hasDraft" | "onMain" | "revision" | "updatedAt" | "updatedBy" | "ref"
>;

function documentFromFile(
  id: string,
  file: ArticleFile,
  metadataOf: (frontmatterRaw: string) => FileMetadata,
): ArticleDocument {
  const validated = validateArticleId(id);
  if (!validated.ok) {
    throw new Error(`Unexpected article path '${id}'.`);
  }

  const { frontmatterRaw, body } = splitArticleFile(file.text);
  const fileName = id.split("/").at(-1) ?? id;

  return {
    id,
    type: validated.type,
    ...summaryFields(frontmatterRaw, fileName.replace(/\.md$/, "")),
    ...metadataOf(frontmatterRaw),
    body,
    frontmatterRaw,
  };
}

function toHttpError(error: unknown): unknown {
  if (!(error instanceof GitHubError)) {
    return error;
  }

  if (error.kind === "misconfigured") {
    return new CmsApiHttpError(500, "UPSTREAM_MISCONFIGURED", "GitHub refused the CMS.", {
      hint: "Check the GitHub App key, its permissions and the content repository settings.",
      cause: error,
    });
  }
  return new CmsApiHttpError(503, "UPSTREAM_UNAVAILABLE", "GitHub is not available right now.", {
    hint: "Retry later. Unsynced changes stay on this device.",
    cause: error,
    ...(error.retryAfterSeconds !== undefined
      ? { details: { retryAfterSeconds: error.retryAfterSeconds } }
      : {}),
  });
}

async function translateErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw toHttpError(error);
  }
}

export function createArticleHandlers(
  gateway: GitHubGateway,
  drafts: DraftStore,
  options: GitHubArticleStoreOptions = {},
): CmsApiHandlers {
  const { now = () => new Date() } = options;

  function mainEntry(id: string, file: ArticleFile, commitOid: string, committedDate: string) {
    const doc = documentFromFile(id, file, (frontmatterRaw) => ({
      status: statusFromMain(frontmatterRaw),
      hasDraft: false,
      onMain: true,
      revision: mainRevision(file.blobOid),
      updatedAt: mainUpdatedAt(frontmatterRaw, committedDate),
      updatedBy: "web",
      ref: "main",
    }));
    return { doc, commitOid, text: file.text };
  }

  function draftEntry(record: DraftRecord, main: StoredArticle["main"]) {
    const doc = documentFromFile(
      record.id,
      { path: record.id, blobOid: "", text: record.text },
      () => ({
        status: statusFromMain(main?.doc.frontmatterRaw),
        hasDraft: true,
        onMain: main !== undefined,
        revision: record.revision,
        updatedAt: record.updatedAt,
        updatedBy: record.updatedBy,
        ref: "draft",
      }),
    );
    return { doc, record };
  }

  async function loadAll(): Promise<{ articles: Map<string, StoredArticle>; mainOid: string }> {
    const [main, draftRecords] = await Promise.all([gateway.readMainArticles(), drafts.readAll()]);

    const articles = new Map<string, StoredArticle>();
    for (const file of main.files) {
      articles.set(file.path, {
        main: mainEntry(file.path, file, main.commitOid, main.committedDate),
      });
    }

    for (const record of draftRecords) {
      const stored = articles.get(record.id) ?? {};
      stored.draft = draftEntry(record, stored.main);
      articles.set(record.id, stored);
    }

    return { articles, mainOid: main.commitOid };
  }

  async function loadOne(id: string): Promise<{ article: StoredArticle; mainOid: string }> {
    const {
      draft: draftRecord,
      main: { mainOid, read: mainRead },
    } = await drafts.readWithMain(id);

    const article: StoredArticle = {};
    if (mainRead?.file) {
      article.main = mainEntry(id, mainRead.file, mainOid, mainRead.committedDate);
    }
    if (draftRecord) {
      article.draft = draftEntry(draftRecord, article.main);
    }
    return { article, mainOid };
  }

  const { uploadAsset, getAsset, assetManager, planPublicationAssets, copyPublicationAssets } =
    createAssetStack({
      bucket: options.assetUpload?.bucket,
      publicStorage: options.assetUpload?.publicStorage,
      reserveR2Write: options.assetUpload?.reserveR2Write,
      releaseReservedBytes: options.assetUpload?.releaseReservedBytes,
      recordAsset: options.assetUpload?.recordAsset,
      assetIndex: options.assetUpload?.assetIndex,
      randomSuffix: options.assetUpload?.randomSuffix,
      now: () => now().getTime(),
      loadArticleFrontmatterRaw: async (articleId) => {
        const { article } = await loadOne(articleId);
        const doc = article.draft?.doc ?? article.main?.doc;
        return doc?.frontmatterRaw ?? null;
      },
      loadAllArticles: async () => {
        const { articles } = await loadAll();
        return allDocuments(articles);
      },
    });

  const settingsStore = createGitHubSettingsStore(gateway);

  function currentDocuments(articles: Map<string, StoredArticle>): ArticleDocument[] {
    return Array.from(articles.values())
      .map((stored) => stored.draft?.doc ?? stored.main?.doc)
      .filter((doc): doc is ArticleDocument => doc !== undefined);
  }

  function mainArticleTexts(articles: Map<string, StoredArticle>): MainArticleText[] {
    return Array.from(articles.values()).flatMap((stored) =>
      stored.main
        ? [
            {
              id: stored.main.doc.id,
              type: stored.main.doc.type,
              frontmatterRaw: stored.main.doc.frontmatterRaw,
              body: stored.main.doc.body,
            },
          ]
        : [],
    );
  }

  function allDocuments(articles: Map<string, StoredArticle>): ArticleDocument[] {
    return Array.from(articles.values()).flatMap((stored) =>
      [stored.main?.doc, stored.draft?.doc].filter((doc) => doc !== undefined),
    );
  }

  async function openDraft(
    id: string,
    {
      mainOid,
      mainRevision: readRevision,
      baseText,
    }: { mainOid: string; mainRevision: string | undefined; baseText: string | undefined },
    edit: DraftEdit,
  ): Promise<string> {
    const revision = await drafts.open(id, { mainOid, text: baseText }, edit);

    // "No draft" also holds after another device published and closed one, so main is read
    // again. Not a no-op main update in the same call: GitHub is not known to accept one (ADR-101).
    let failure: unknown = revisionConflict(id);
    try {
      if ((await currentMainRevision(id, mainOid, readRevision)) === readRevision) {
        return revision;
      }
    } catch (error) {
      failure = error;
    }

    await drafts.undoOpen(id, revision);
    throw failure;
  }

  async function currentMainRevision(
    id: string,
    knownOid: string,
    knownRevision: string | undefined,
  ) {
    const mainOid = await gateway.readRef(MAIN_REF);
    if (!mainOid) {
      throw new GitHubError("misconfigured", "The content repository has no main branch.");
    }
    if (mainOid === knownOid) {
      return knownRevision;
    }

    const [read] = await gateway.readFiles([{ commitOid: mainOid, path: id }]);
    return read?.file ? mainRevision(read.file.blobOid) : undefined;
  }

  async function createDraft(
    principal: CmsApiPrincipal,
    mainOid: string,
    article: NewArticle,
    subject: string,
  ): Promise<ArticleDocument> {
    const revision = await openDraft(
      article.id,
      { mainOid, mainRevision: undefined, baseText: undefined },
      {
        subject,
        actor: principal.actor,
        text: joinArticleFile(article.frontmatterRaw, article.body),
      },
    );

    return newDraftDocument(article, {
      revision,
      updatedAt: now().toISOString(),
      updatedBy: principal.actor,
    });
  }

  async function saveDraft(
    id: string,
    { article, mainOid }: { article: StoredArticle; mainOid: string },
    edit: DraftEdit,
  ): Promise<string> {
    if (!article.draft) {
      // Based on the main commit the revision's blob was read from, so the draft starts from what the editor saw.
      return openDraft(
        id,
        { mainOid, mainRevision: article.main?.doc.revision, baseText: article.main?.text },
        edit,
      );
    }

    return drafts.save(article.draft.record, edit);
  }

  async function readVersion({ id, commit }: GetVersionQuery): Promise<ArticleVersion> {
    const record = await drafts.readVersion(id, commit);
    return {
      id,
      commit: record.commit,
      committedDate: record.committedDate,
      actor: record.actor,
      restoredFrom: record.restoredFrom,
      ...splitArticleFile(record.text),
    };
  }

  async function removedDocuments(): Promise<ArticleDocument[]> {
    const { articles } = await loadAll();
    const records = await drafts.readRemoved(new Set(articles.keys()));

    return records.map((record) =>
      documentFromFile(record.id, { path: record.id, blobOid: "", text: record.text }, () => ({
        status: statusFromMain(undefined),
        hasDraft: false,
        onMain: false,
        revision: record.revision,
        updatedAt: record.updatedAt,
        updatedBy: record.updatedBy,
        ref: "draft",
      })),
    );
  }

  return {
    listArticles(
      _principal: CmsApiPrincipal,
      query: ListArticlesQuery,
    ): Promise<{ items: ArticleListItem[]; meta: ListArticlesMeta }> {
      return translateErrors(async () => {
        if (query.removed) {
          return listRemovedPage(await removedDocuments(), query);
        }
        const { articles } = await loadAll();
        return listPage(currentDocuments(articles), query);
      });
    },

    getSyncState(): Promise<ArticleSyncState> {
      return translateErrors(() => drafts.readSyncState());
    },

    getArticle(_principal: CmsApiPrincipal, query: GetArticleQuery): Promise<ArticleDocument> {
      return translateErrors(async () => {
        const { article } = await loadOne(query.id);

        if (query.ref === "main") {
          if (!article.main) {
            throw new CmsApiHttpError(
              404,
              "NOT_FOUND",
              `Article '${query.id}' does not exist on main yet.`,
            );
          }
          return article.main.doc;
        }

        const doc = article.draft?.doc ?? article.main?.doc;
        if (!doc) {
          throw notFound(query.id);
        }
        return doc;
      });
    },

    listBacklinks(
      _principal: CmsApiPrincipal,
      query: ListBacklinksQuery,
    ): Promise<ArticleSummary[]> {
      return translateErrors(async () => {
        const { articles } = await loadAll();
        const stored = articles.get(query.id);
        const target = stored?.draft?.doc ?? stored?.main?.doc;
        if (!target) {
          throw notFound(query.id);
        }
        return findBacklinks(currentDocuments(articles), target);
      });
    },

    createArticle(principal: CmsApiPrincipal, input: CreateArticleInput): Promise<ArticleDocument> {
      return translateErrors(async () => {
        const { articles, mainOid } = await loadAll();
        const id = assertCreatable(allDocuments(articles), input);

        const article = { id, type: input.type, slug: input.slug, ...buildNewArticle(input) };
        return createDraft(principal, mainOid, article, `Create ${id}`);
      });
    },

    duplicateArticle(
      principal: CmsApiPrincipal,
      input: DuplicateArticleInput,
    ): Promise<ArticleDocument> {
      return translateErrors(async () => {
        const { articles, mainOid } = await loadAll();
        const stored = articles.get(input.id);
        const source = stored?.draft?.doc ?? stored?.main?.doc;
        const article = buildDuplicate(allDocuments(articles), source, input);

        return createDraft(principal, mainOid, article, `Duplicate ${input.id} to ${article.id}`);
      });
    },

    updateArticle(principal: CmsApiPrincipal, input: UpdateArticleInput): Promise<ArticleDocument> {
      return translateErrors(async () => {
        const loaded = await loadOne(input.id);
        const { article } = loaded;
        const current = article.draft?.doc ?? article.main?.doc;
        if (!current) {
          throw notFound(input.id);
        }
        if (current.revision !== input.revision) {
          throw revisionConflict(input.id);
        }

        const next = applyUpdate(current, input);
        if (next.frontmatterRaw === current.frontmatterRaw && next.body === current.body) {
          return current;
        }

        const revision = await saveDraft(input.id, loaded, {
          subject: `Update ${input.id}`,
          actor: principal.actor,
          text: joinArticleFile(next.frontmatterRaw, next.body),
          autosave: input.autosave,
        });

        return {
          ...current,
          ...summaryFields(next.frontmatterRaw, current.slug),
          ...next,
          hasDraft: true,
          revision,
          updatedAt: now().toISOString(),
          updatedBy: principal.actor,
          ref: "draft",
        };
      });
    },

    discardDraft(
      _principal: CmsApiPrincipal,
      input: DiscardDraftInput,
    ): Promise<DiscardDraftResult> {
      return translateErrors(async () => {
        const { article } = await loadOne(input.id);
        const current = article.draft?.doc ?? article.main?.doc;
        if (!current) {
          throw notFound(input.id);
        }
        if (!article.draft) {
          throw noDraft(input.id);
        }
        if (current.revision !== input.revision) {
          throw revisionConflict(input.id);
        }

        const lifecycleId = await drafts.discard(article.draft.record);
        return { id: input.id, lifecycleId, article: article.main?.doc ?? null };
      });
    },

    listHistory(_principal: CmsApiPrincipal, query: GetHistoryQuery): Promise<LifecycleSummary[]> {
      return translateErrors(() => drafts.listHistory(query.id));
    },

    listVersions(_principal: CmsApiPrincipal, query: ListVersionsQuery): Promise<VersionSummary[]> {
      return translateErrors(() => drafts.listVersions(query.id, query.lifecycle));
    },

    getVersion(_principal: CmsApiPrincipal, query: GetVersionQuery): Promise<ArticleVersion> {
      return translateErrors(() => readVersion(query));
    },

    restoreVersion(
      principal: CmsApiPrincipal,
      input: RestoreVersionInput,
    ): Promise<ArticleDocument> {
      return translateErrors(async () => {
        const [loaded, version] = await Promise.all([loadOne(input.id), readVersion(input)]);
        const { article } = loaded;
        const current = article.draft?.doc ?? article.main?.doc;
        assertRestorable(input.id, current, input.revision);
        if (current?.frontmatterRaw === version.frontmatterRaw && current.body === version.body) {
          return current;
        }

        const validated = validateArticleId(input.id);
        if (!validated.ok) {
          throw notFound(input.id);
        }
        const fileName = input.id.split("/").at(-1) ?? input.id;
        const fallbackSlug = fileName.replace(/\.md$/, "");
        if (!current) {
          const { articles } = await loadAll();
          assertRestoreSlugAvailable(
            allDocuments(articles),
            validated.type,
            summaryFields(version.frontmatterRaw, fallbackSlug).slug,
          );
        }

        const previous = article.main !== undefined ? current : undefined;
        assertSavableFrontmatter(validated.type, version.frontmatterRaw, previous);
        const frontmatterRaw = frontmatterForRestore(
          validated.type,
          version.frontmatterRaw,
          fallbackSlug,
          article.main !== undefined,
        );
        if (frontmatterRaw !== version.frontmatterRaw) {
          assertSavableFrontmatter(validated.type, frontmatterRaw, previous);
        }

        const text = joinArticleFile(frontmatterRaw, version.body);
        const restored = documentFromFile(input.id, { path: input.id, blobOid: "", text }, () => ({
          status: statusFromMain(article.main?.doc.frontmatterRaw),
          hasDraft: true,
          onMain: article.main !== undefined,
          revision: "",
          updatedAt: now().toISOString(),
          updatedBy: principal.actor,
          ref: "draft",
        }));

        const revision = await saveDraft(input.id, loaded, {
          subject: `Restore ${input.id}`,
          actor: principal.actor,
          text,
          restoredFrom: version.commit,
        });
        return { ...restored, revision };
      });
    },

    uploadAsset(_principal: CmsApiPrincipal, input: UploadAssetInput) {
      return translateErrors(() => uploadAsset(input));
    },

    getAsset(_principal: CmsApiPrincipal, query: GetAssetQuery) {
      return translateErrors(() => getAsset(query));
    },

    listAssets(_principal: CmsApiPrincipal, query: { scope?: "draft" | "public"; q?: string }) {
      return assetManager.listAssets(query);
    },

    listOrphanAssets(_principal: CmsApiPrincipal) {
      return translateErrors(() => assetManager.listOrphanAssets());
    },

    deleteAsset(_principal: CmsApiPrincipal, query: { key: string }) {
      return translateErrors(() => assetManager.deleteAsset(query));
    },

    rebuildAssetIndex(_principal: CmsApiPrincipal) {
      return assetManager.rebuildAssetIndex();
    },

    getSettings(_principal: CmsApiPrincipal) {
      return translateErrors(() => settingsStore.getSettings());
    },

    updateSettings(
      _principal: CmsApiPrincipal,
      input: Parameters<typeof settingsStore.updateSettings>[0],
    ) {
      return translateErrors(() => settingsStore.updateSettings(input));
    },

    publishArticle(principal: CmsApiPrincipal, input: PublishArticleInput): Promise<PublishResult> {
      return translateErrors(async () => {
        const { articles, mainOid } = await loadAll();
        const stored = articles.get(input.id);
        const current = stored?.draft?.doc ?? stored?.main?.doc;
        if (!stored || !current) {
          throw notFound(input.id);
        }
        if (current.revision !== input.revision) {
          throw revisionConflict(input.id);
        }

        const preparation = preparePublication({
          id: input.id,
          type: current.type,
          frontmatterRaw: current.frontmatterRaw,
          body: current.body,
          mainFrontmatterRaw: stored.main?.doc.frontmatterRaw,
          mainArticles: mainArticleTexts(articles),
          now: now(),
          resetPublishDate: input.resetPublishDate,
        });
        assertPublishable(preparation);

        const text = joinArticleFile(preparation.frontmatterRaw, current.body);
        drafts.assertArticleSize(text);

        const { assertStillProtected } = await copyPublicationAssets(
          referencedAssetKeys({
            id: input.id,
            body: current.body,
            frontmatterRaw: preparation.frontmatterRaw,
          }),
        );

        const publishOid = await drafts.publish({
          id: input.id,
          mainOid,
          draft: stored.draft?.record,
          subject: `content(${current.type}): publish ${current.slug}`,
          actor: principal.actor,
          text,
          assertStillProtected,
        });

        return {
          id: input.id,
          status: "published",
          publishedAt: preparation.timestamp,
          commitSha: publishOid,
        };
      });
    },

    getPublicationCheck(
      _principal: CmsApiPrincipal,
      query: GetPublicationCheckQuery,
    ): Promise<PublicationCheckResult> {
      return translateErrors(async () => {
        const { articles } = await loadAll();
        const stored = articles.get(query.id);
        const current = stored?.draft?.doc ?? stored?.main?.doc;
        if (!stored || !current) {
          throw notFound(query.id);
        }

        const preparation = preparePublication({
          id: query.id,
          type: current.type,
          frontmatterRaw: current.frontmatterRaw,
          body: current.body,
          mainFrontmatterRaw: stored.main?.doc.frontmatterRaw,
          mainArticles: mainArticleTexts(articles),
          now: now(),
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
          keptPublishDate: preparation.keptPublishDate,
          frontmatterIssues: preparation.frontmatterIssues,
          referenceIssues: preparation.referenceIssues,
          assetsToCopy: plan.assetsToCopy,
          missingAssets: plan.missingAssets,
        };
      });
    },

    getDeployStatus(
      _principal: CmsApiPrincipal,
      query: GetDeployStatusQuery,
    ): Promise<DeployStatusResult> {
      return translateErrors(async () =>
        deployStatusFromRuns(await gateway.listRunsForCommit(query.commitSha)),
      );
    },

    unpublishArticle(
      principal: CmsApiPrincipal,
      input: UnpublishArticleInput,
    ): Promise<UnpublishResult> {
      return translateErrors(async () => {
        const { article, mainOid } = await loadOne(input.id);
        const current = article.draft?.doc ?? article.main?.doc;
        if (!current) {
          throw notFound(input.id);
        }
        const mainRead = article.main ? readFrontmatter(article.main.doc.frontmatterRaw) : null;
        if (!article.main || !mainRead?.ok || mainRead.fields.isPublish !== true) {
          throw notPublished(input.id);
        }
        if (current.revision !== input.revision) {
          throw revisionConflict(input.id);
        }

        const text = joinArticleFile(
          prepareUnpublish(article.main.doc.frontmatterRaw, now()),
          article.main.doc.body,
        );
        const commitOid = await gateway.createCommit({
          parentOid: mainOid,
          message: contentCommitMessage(
            {
              subject: `content(${article.main.doc.type}): unpublish ${article.main.doc.slug}`,
              actor: principal.actor,
            },
            null,
          ),
          files: [{ path: input.id, text }],
        });
        await drafts.updateMain(input.id, mainOid, commitOid);

        return { id: input.id, status: "unpublished", commitSha: commitOid };
      });
    },

    deleteArticle(
      principal: CmsApiPrincipal,
      input: DeleteArticleInput,
    ): Promise<DeleteArticleResult> {
      return translateErrors(async () => {
        const { article, mainOid } = await loadOne(input.id);
        const current = article.draft?.doc ?? article.main?.doc;
        if (!current) {
          throw notFound(input.id);
        }
        if (!article.main) {
          throw notOnMain(input.id);
        }
        if (current.revision !== input.revision) {
          throw revisionConflict(input.id);
        }

        const commitOid = await drafts.deleteFromMain({
          id: input.id,
          mainOid,
          mainText: article.main.text,
          draft: article.draft?.record,
          subject: `content(${article.main.doc.type}): delete ${article.main.doc.slug}`,
          actor: principal.actor,
        });

        return { id: input.id, commitSha: commitOid };
      });
    },
  };
}

export function createGitHubArticleHandlers(
  gateway: GitHubGateway,
  options: GitHubArticleStoreOptions = {},
): CmsApiHandlers {
  const drafts = createGitHubDraftStore(gateway, {
    now: options.now,
    sleep: options.sleep,
    assertWritable: options.assertWritable,
  });
  return createArticleHandlers(gateway, drafts, options);
}
