// Articles on GitHub: main holds published state, `refs/heads/draft/<id>` holds
// one draft lifecycle per article (ADR-055, ADR-059).
import {
  type ArticleDocument,
  type ArticleListItem,
  type ArticleSummary,
  type ArticleSyncState,
  type ArticleVersion,
  buildNewArticle,
  CmsApiHttpError,
  type CmsActorType,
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
  type NewArticle,
  newDraftDocument,
  noDraft,
  notFound,
  revisionConflict,
  splitArticleFile,
  statusFromMain,
  summaryFields,
  versionNotFound,
  versionToRestore,
} from "../articles";
import {
  type ArticleFile,
  type CommitInfo,
  GitHubError,
  type GitHubGateway,
  type RefUpdate,
} from "./gateway";
import {
  createLifecycleId,
  decodeArticleIdFromRef,
  draftRefName,
  HISTORY_REF_PREFIX,
  historyRefName,
  historyRefPrefix,
  isLifecycleId,
  LIFECYCLE_TRAILER,
  lifecycleCommitMessage,
  lifecycleIdOf,
  lifecycleStartedAt,
  parseHistoryRefName,
  RESTORED_FROM_TRAILER,
  trailerOf,
  ZERO_OID,
} from "./ref-names";
import {
  assertPublishable,
  deployStatusFromRuns,
  type MainArticleText,
  notOnMain,
  notPublished,
  preparePublication,
  prepareUnpublish,
} from "../publication";
import { createGitHubSettingsStore } from "./settings-store";
import type { AssetUploadDeps } from "../r2/asset-upload";
import type { AssetIndexStore } from "../r2/asset-manager";
import { createAssetStack } from "../r2/asset-stack";
import { referencedAssetKeys, type PublicStorage } from "../r2/publication-assets";

const ACTOR_TRAILER = "CMS-Actor";

const MAIN_REF = "refs/heads/main";
const DRAFT_REF_PREFIX = "refs/heads/draft/";

// Re-sends after a refusal that left every ref unchanged. Longer waits are left
// to the 30-second autosave and the client's retry, so a request never holds the Worker long.
const RETRY_DELAYS_MS = [1000, 2000];

interface StoredArticle {
  main?: { doc: ArticleDocument; commitOid: string };
  /** `lifecycleId` is `null` when the head was not written by the CMS. */
  draft?: { doc: ArticleDocument; headOid: string; lifecycleId: string | null };
}

interface DraftCommit {
  subject: string;
  actor: CmsActorType;
  text: string;
  /** The version a restore copies. */
  restoredFrom?: string;
}

export interface GitHubArticleStoreOptions {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Where image uploads go (ADR-068) and downloads read from (ADR-069).
   * Without a bucket both answer 503, which is also what an unconfigured
   * deployment does.
   */
  assetUpload?: Pick<
    AssetUploadDeps,
    "bucket" | "reserveR2Write" | "releaseReservedBytes" | "recordAsset" | "randomSuffix"
  > & {
    /** Index backing for list/orphan/delete/rebuild (ADR-072). */
    assetIndex?: AssetIndexStore;
    /** Public bucket and copy tracker for publishing (ADR-083, ADR-108); absent stays unconfigured. */
    publicStorage?: PublicStorage;
  };
}

function mainRevision(blobOid: string) {
  return `v1:m:${blobOid}`;
}

function draftRevision(headOid: string) {
  return `v1:d:${headOid}`;
}

function actorOf(commitMessage: string): CmsActorType {
  const match = new RegExp(`^${ACTOR_TRAILER}: (web|cli)$`, "m").exec(commitMessage);
  return match?.[1] === "cli" ? "cli" : "web";
}

// Every content commit repeats the lifecycle trailer, so a discard reads the
// lifecycle from the head instead of walking back to the empty commit (ADR-061).
function contentCommitMessage(
  { subject, actor, restoredFrom }: DraftCommit,
  lifecycleId: string | null,
) {
  const trailers = [`${ACTOR_TRAILER}: ${actor}`];
  if (lifecycleId !== null) {
    trailers.push(`${LIFECYCLE_TRAILER}: ${lifecycleId}`);
  }
  if (restoredFrom !== undefined) {
    trailers.push(`${RESTORED_FROM_TRAILER}: ${restoredFrom}`);
  }
  return `${subject}\n\n${trailers.join("\n")}\n`;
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

function versionOf(commit: Pick<CommitInfo, "oid" | "committedDate" | "message">): VersionSummary {
  return {
    commit: commit.oid,
    committedDate: commit.committedDate,
    actor: actorOf(commit.message),
    restoredFrom: trailerOf(commit.message, RESTORED_FROM_TRAILER),
  };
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

export function createGitHubArticleHandlers(
  gateway: GitHubGateway,
  options: GitHubArticleStoreOptions = {},
): CmsApiHandlers {
  const { now = () => new Date(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = options;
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
    return { doc, commitOid };
  }

  function draftEntry(
    id: string,
    read: { commitOid: string; committedDate: string; message: string; file: ArticleFile },
    main: StoredArticle["main"],
  ) {
    const doc = documentFromFile(id, read.file, () => ({
      status: statusFromMain(main?.doc.frontmatterRaw),
      hasDraft: true,
      onMain: main !== undefined,
      revision: draftRevision(read.commitOid),
      updatedAt: read.committedDate,
      updatedBy: actorOf(read.message),
      ref: "draft",
    }));
    return { doc, headOid: read.commitOid, lifecycleId: lifecycleIdOf(read.message) };
  }

  async function loadAll(): Promise<{ articles: Map<string, StoredArticle>; mainOid: string }> {
    const [main, draftRefs] = await Promise.all([
      gateway.readMainArticles(),
      gateway.listRefs(DRAFT_REF_PREFIX),
    ]);

    const articles = new Map<string, StoredArticle>();
    for (const file of main.files) {
      articles.set(file.path, {
        main: mainEntry(file.path, file, main.commitOid, main.committedDate),
      });
    }

    const drafts = draftRefs
      .map((ref) => ({
        id: decodeArticleIdFromRef(ref.name.slice(DRAFT_REF_PREFIX.length)),
        ...ref,
      }))
      .filter((ref) => validateArticleId(ref.id).ok);
    const reads = await gateway.readFiles(
      drafts.map((ref) => ({ commitOid: ref.oid, path: ref.id })),
    );

    drafts.forEach((ref, index) => {
      const read = reads[index];
      // A draft without the file is a deletion in progress (Phase 5); main still shows the article.
      if (!read?.file) {
        return;
      }
      const stored = articles.get(ref.id) ?? {};
      stored.draft = draftEntry(ref.id, { ...read, file: read.file }, stored.main);
      articles.set(ref.id, stored);
    });

    return { articles, mainOid: main.commitOid };
  }

  async function loadOne(id: string): Promise<{ article: StoredArticle; mainOid: string }> {
    const [draftOid, mainOid] = await Promise.all([
      gateway.readRef(draftRefName(id)),
      gateway.readRef(MAIN_REF),
    ]);
    if (!mainOid) {
      throw new GitHubError("misconfigured", "The content repository has no main branch.");
    }

    const requests = [{ commitOid: mainOid, path: id }];
    if (draftOid) {
      requests.push({ commitOid: draftOid, path: id });
    }
    const [mainRead, draftRead] = await gateway.readFiles(requests);

    const article: StoredArticle = {};
    if (mainRead?.file) {
      article.main = mainEntry(id, mainRead.file, mainOid, mainRead.committedDate);
    }
    if (draftRead?.file) {
      article.draft = draftEntry(id, { ...draftRead, file: draftRead.file }, article.main);
    }
    return { article, mainOid };
  }

  // The asset key is named from the frontmatter the editor would see, draft
  // first, so a slug edited in the draft is the one the image is named by.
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
        // Main and draft texts alike: a reference in either keeps the asset.
        return allDocuments(articles);
      },
    });

  const settingsStore = createGitHubSettingsStore(gateway);

  function currentDocuments(articles: Map<string, StoredArticle>): ArticleDocument[] {
    return Array.from(articles.values())
      .map((stored) => stored.draft?.doc ?? stored.main?.doc)
      .filter((doc): doc is ArticleDocument => doc !== undefined);
  }

  /** Main texts only: publication checks judge slugs and references on main (ADR-082). */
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

  /** Main and draft texts alike, since a new slug must be free in both. */
  function allDocuments(articles: Map<string, StoredArticle>): ArticleDocument[] {
    return Array.from(articles.values()).flatMap((stored) =>
      [stored.main?.doc, stored.draft?.doc].filter((doc) => doc !== undefined),
    );
  }

  /** The lifecycle commit (ADR-055) then the content commit; returns the content commit. */
  async function startDraft(id: string, mainOid: string, commit: DraftCommit) {
    const lifecycleId = createLifecycleId(now());
    const lifecycleOid = await gateway.createCommit({
      parentOid: mainOid,
      message: lifecycleCommitMessage(id, lifecycleId),
      files: [],
    });
    return gateway.createCommit({
      parentOid: lifecycleOid,
      message: contentCommitMessage(commit, lifecycleId),
      files: [{ path: id, text: commit.text }],
    });
  }

  /**
   * Creates the draft ref of an article that has none. `mainRevision` is what main held when
   * `mainOid` was read, `undefined` for an article that was not on main.
   */
  async function openDraft(
    id: string,
    read: { mainOid: string; mainRevision: string | undefined },
    commit: DraftCommit,
  ) {
    const name = draftRefName(id);
    let { mainOid } = read;

    for (let attempt = 0; ; attempt += 1) {
      // An absent draft may also mean that the lost update landed and the draft was closed since.
      // Re-sending the same commits would reopen that lifecycle, so each attempt opens its own (ADR-101).
      const headOid = await startDraft(id, mainOid, commit);
      try {
        // Main is not changed, only required to be where the save was based: a draft of an older
        // main could be opened and published by another device, undoing a publication (ADR-117).
        await gateway.updateRefs([
          { name: MAIN_REF, beforeOid: mainOid, afterOid: mainOid },
          { name, beforeOid: ZERO_OID, afterOid: headOid },
        ]);
        return headOid;
      } catch (error) {
        if (!(error instanceof GitHubError) || error.kind === "misconfigured") {
          throw error;
        }

        const draftOid = await gateway.readRef(name);
        if (draftOid === headOid) {
          return headOid;
        }
        const main = await readMainRevision(id, { ...read, mainOid });
        if (draftOid !== null || main.revision !== read.mainRevision) {
          throw revisionConflict(id);
        }

        await waitBeforeResend(attempt, error);
        mainOid = main.oid;
      }
    }
  }

  /** Main and the article's revision on it now; reads no file while main is still at `mainOid`. */
  async function readMainRevision(
    id: string,
    { mainOid, mainRevision: knownRevision }: { mainOid: string; mainRevision: string | undefined },
  ) {
    const oid = await gateway.readRef(MAIN_REF);
    if (!oid) {
      throw new GitHubError("misconfigured", "The content repository has no main branch.");
    }
    if (oid === mainOid) {
      return { oid, revision: knownRevision };
    }

    const [read] = await gateway.readFiles([{ commitOid: oid, path: id }]);
    return { oid, revision: read?.file ? mainRevision(read.file.blobOid) : undefined };
  }

  async function createDraft(
    principal: CmsApiPrincipal,
    mainOid: string,
    article: NewArticle,
    subject: string,
  ): Promise<ArticleDocument> {
    const headOid = await openDraft(
      article.id,
      { mainOid, mainRevision: undefined },
      {
        subject,
        actor: principal.actor,
        text: joinArticleFile(article.frontmatterRaw, article.body),
      },
    );

    return newDraftDocument(article, {
      revision: draftRevision(headOid),
      updatedAt: now().toISOString(),
      updatedBy: principal.actor,
    });
  }

  /**
   * A head the CMS did not write has no lifecycle. A marker commit on top gives
   * it one, so the history keeps the text that head holds (ADR-061).
   */
  async function ensureLifecycle(
    id: string,
    { headOid, lifecycleId }: { headOid: string; lifecycleId: string | null },
  ) {
    if (lifecycleId !== null) {
      return { headOid, lifecycleId };
    }
    const created = createLifecycleId(now());
    const markerOid = await gateway.createCommit({
      parentOid: headOid,
      message: lifecycleCommitMessage(id, created),
      files: [],
    });
    return { headOid: markerOid, lifecycleId: created };
  }

  /** Commits onto the draft, starting one from main if there is none; returns the new head. */
  async function saveDraft(
    id: string,
    { article, mainOid }: { article: StoredArticle; mainOid: string },
    commit: DraftCommit,
  ) {
    if (!article.draft) {
      // Based on the main commit the revision's blob was read from, so the draft starts from what the editor saw.
      return openDraft(id, { mainOid, mainRevision: article.main?.doc.revision }, commit);
    }

    // A restore replaces the whole text, so what it replaces must stay listed as a version.
    const parent =
      commit.restoredFrom === undefined ? article.draft : await ensureLifecycle(id, article.draft);
    const headOid = await gateway.createCommit({
      parentOid: parent.headOid,
      message: contentCommitMessage(commit, parent.lifecycleId),
      files: [{ path: id, text: commit.text }],
    });
    await applyRefUpdates(id, [
      { name: draftRefName(id), beforeOid: article.draft.headOid, afterOid: headOid },
    ]);
    return headOid;
  }

  async function readVersion({ id, commit }: GetVersionQuery): Promise<ArticleVersion> {
    // shortcut: any commit holding the file is served, not only this article's lifecycles;
    // it is the same repository and Web only. Check membership if the CLI ever reads history.
    const [read] = await gateway.readFiles([{ commitOid: commit, path: id }]);
    if (!read?.file) {
      throw versionNotFound(id);
    }
    return {
      id,
      ...versionOf({ oid: read.commitOid, ...read }),
      ...splitArticleFile(read.file.text),
    };
  }

  /** Gives up once every re-send is used. */
  async function waitBeforeResend(attempt: number, error: GitHubError) {
    const delay = RETRY_DELAYS_MS[attempt];
    if (delay === undefined) {
      throw new GitHubError("unavailable", error.message, error.retryAfterSeconds);
    }
    await sleep(delay);
  }

  /** ADR-055: after any failure, re-read the refs instead of trusting the error. */
  async function applyRefUpdates(id: string, updates: RefUpdate[]) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await gateway.updateRefs(updates);
        return;
      } catch (error) {
        if (!(error instanceof GitHubError) || error.kind === "misconfigured") {
          throw error;
        }

        const current = await Promise.all(
          updates.map(async (update) => (await gateway.readRef(update.name)) ?? ZERO_OID),
        );
        if (updates.every((update, i) => current[i] === update.afterOid)) {
          return;
        }
        if (!updates.every((update, i) => current[i] === update.beforeOid)) {
          throw revisionConflict(id);
        }

        await waitBeforeResend(attempt, error);
      }
    }
  }

  /**
   * The head's lifecycle, newest first: parents are followed while they carry
   * the head's lifecycle ID. A head without one stands alone (ADR-061).
   */
  async function lifecycleCommits(headOid: string): Promise<CommitInfo[]> {
    const loaded = new Map<string, CommitInfo>();
    const chain: CommitInfo[] = [];
    let page = 1;
    let exhausted = false;
    let lifecycleId: string | null = null;

    for (let oid: string | undefined = headOid; oid !== undefined;) {
      const commit = loaded.get(oid);
      if (!commit) {
        if (exhausted) {
          break;
        }
        // REST orders by date, so a parent can sit on any later page.
        const commits = await gateway.listCommits(headOid, page);
        page += 1;
        exhausted = commits.length === 0;
        for (const item of commits) {
          loaded.set(item.oid, item);
        }
        continue;
      }

      const commitLifecycle = lifecycleIdOf(commit.message);
      if (chain.length === 0) {
        lifecycleId = commitLifecycle;
      } else if (commitLifecycle !== lifecycleId) {
        break;
      }
      chain.push(commit);
      oid = lifecycleId === null ? undefined : commit.parentOids[0];
    }

    return chain;
  }

  async function removedDocuments(): Promise<ArticleDocument[]> {
    const [{ articles }, historyRefs] = await Promise.all([
      loadAll(),
      gateway.listRefs(HISTORY_REF_PREFIX),
    ]);

    // Lifecycle IDs sort by time, so the greatest is the latest.
    const latest = new Map<string, { lifecycleId: string; oid: string }>();
    for (const ref of historyRefs) {
      const parsed = parseHistoryRefName(ref.name);
      if (!parsed || articles.has(parsed.articleId) || !validateArticleId(parsed.articleId).ok) {
        continue;
      }
      const seen = latest.get(parsed.articleId);
      if (!seen || seen.lifecycleId < parsed.lifecycleId) {
        latest.set(parsed.articleId, { lifecycleId: parsed.lifecycleId, oid: ref.oid });
      }
    }

    const ids = [...latest.keys()];
    // shortcut: one query for every removed article; measured at PoC scale only (ADR-061).
    const reads = await gateway.readFiles(
      ids.map((id) => ({ commitOid: latest.get(id)?.oid ?? "", path: id })),
    );

    return ids.map((id, index) => {
      const read = reads[index];
      if (!read) {
        throw new GitHubError("unavailable", "A history head could not be read.");
      }
      // A head without the file still lists its ID, so its history stays reachable.
      const file = read.file ?? { path: id, blobOid: "", text: "" };
      return documentFromFile(id, file, () => ({
        status: statusFromMain(undefined),
        hasDraft: false,
        onMain: false,
        revision: `v1:h:${read.commitOid}`,
        updatedAt: read.committedDate,
        updatedBy: actorOf(read.message),
        ref: "draft",
      }));
    });
  }

  return {
    listArticles(
      _principal: CmsApiPrincipal,
      query: ListArticlesQuery,
    ): Promise<{ items: ArticleListItem[]; meta: ListArticlesMeta }> {
      return translateErrors(async () => {
        if (query.removed) {
          // Status and tag describe live articles, so only keyword and type apply here.
          return listPage(await removedDocuments(), {
            ...query,
            status: undefined,
            tag: undefined,
          });
        }
        const { articles } = await loadAll();
        return listPage(currentDocuments(articles), query);
      });
    },

    getSyncState(): Promise<ArticleSyncState> {
      return translateErrors(async () => {
        const { mainOid, draftRefs } = await gateway.readSyncState();
        const drafts: Record<string, string> = {};
        for (const ref of draftRefs) {
          if (!ref.name.startsWith(DRAFT_REF_PREFIX)) {
            continue;
          }
          const id = decodeArticleIdFromRef(ref.name.slice(DRAFT_REF_PREFIX.length));
          if (validateArticleId(id).ok) {
            drafts[id] = draftRevision(ref.oid);
          }
        }
        return { mainVersion: mainOid, drafts };
      });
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
        // ADR-047: an unchanged save still checks the revision but commits nothing.
        if (next.frontmatterRaw === current.frontmatterRaw && next.body === current.body) {
          return current;
        }

        const headOid = await saveDraft(input.id, loaded, {
          subject: `Update ${input.id}`,
          actor: principal.actor,
          text: joinArticleFile(next.frontmatterRaw, next.body),
        });

        return {
          ...current,
          ...summaryFields(next.frontmatterRaw, current.slug),
          ...next,
          hasDraft: true,
          revision: draftRevision(headOid),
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
        // Before the revision: a main-only article has nothing to discard, whatever revision was sent.
        if (!article.draft) {
          throw noDraft(input.id);
        }
        if (current.revision !== input.revision) {
          throw revisionConflict(input.id);
        }

        const { headOid } = article.draft;
        const { headOid: historyOid, lifecycleId } = await ensureLifecycle(input.id, article.draft);

        // One atomic update: the history ref never exists without the draft gone, or the reverse (ADR-061).
        await applyRefUpdates(input.id, [
          {
            name: historyRefName(input.id, lifecycleId),
            beforeOid: ZERO_OID,
            afterOid: historyOid,
          },
          { name: draftRefName(input.id), beforeOid: headOid, afterOid: ZERO_OID },
        ]);

        return { id: input.id, lifecycleId, article: article.main?.doc ?? null };
      });
    },

    listHistory(_principal: CmsApiPrincipal, query: GetHistoryQuery): Promise<LifecycleSummary[]> {
      return translateErrors(async () => {
        const [draftOid, historyRefs] = await Promise.all([
          gateway.readRef(draftRefName(query.id)),
          gateway.listRefs(historyRefPrefix(query.id)),
        ]);

        const discarded = historyRefs
          .map((ref) => parseHistoryRefName(ref.name)?.lifecycleId)
          .filter((lifecycleId) => lifecycleId !== undefined)
          .sort()
          .reverse()
          .map((lifecycleId): LifecycleSummary => ({
            lifecycleId,
            state: "discarded",
            startedAt: lifecycleStartedAt(lifecycleId),
          }));
        if (!draftOid) {
          return discarded;
        }

        const [head] = await gateway.readFiles([{ commitOid: draftOid, path: query.id }]);
        const lifecycleId = head ? lifecycleIdOf(head.message) : null;
        return [
          {
            lifecycleId,
            state: "editing",
            startedAt: lifecycleId === null ? null : lifecycleStartedAt(lifecycleId),
          },
          ...discarded,
        ];
      });
    },

    listVersions(_principal: CmsApiPrincipal, query: ListVersionsQuery): Promise<VersionSummary[]> {
      return translateErrors(async () => {
        if (query.lifecycle !== undefined && !isLifecycleId(query.lifecycle)) {
          throw versionNotFound(query.id);
        }
        const headOid = await gateway.readRef(
          query.lifecycle === undefined
            ? draftRefName(query.id)
            : historyRefName(query.id, query.lifecycle),
        );
        if (!headOid) {
          throw versionNotFound(query.id);
        }

        const commits = await lifecycleCommits(headOid);
        const oldest = commits.at(-1);
        if (oldest) {
          // The empty commit that opens a new article's lifecycle has no file to show.
          const [read] = await gateway.readFiles([{ commitOid: oldest.oid, path: query.id }]);
          if (!read?.file) {
            commits.pop();
          }
        }
        return commits.map(versionOf);
      });
    },

    getVersion(_principal: CmsApiPrincipal, query: GetVersionQuery): Promise<ArticleVersion> {
      return translateErrors(() => readVersion(query));
    },

    restoreVersion(
      principal: CmsApiPrincipal,
      input: RestoreVersionInput,
    ): Promise<ArticleDocument> {
      return translateErrors(async () => {
        const [loaded, stored] = await Promise.all([loadOne(input.id), readVersion(input)]);
        const { article } = loaded;
        const current = article.draft?.doc ?? article.main?.doc;
        assertRestorable(input.id, current, input.revision);
        const version = versionToRestore(stored, current);
        if (current?.frontmatterRaw === version.frontmatterRaw && current.body === version.body) {
          return current;
        }

        const validated = validateArticleId(input.id);
        if (!validated.ok) {
          throw notFound(input.id);
        }
        const fileName = input.id.split("/").at(-1) ?? input.id;
        const fallbackSlug = fileName.replace(/\.md$/, "");
        // A removed article is created again, so its slug must still be free (#127).
        if (!current) {
          const { articles } = await loadAll();
          assertRestoreSlugAvailable(
            allDocuments(articles),
            validated.type,
            summaryFields(version.frontmatterRaw, fallbackSlug).slug,
          );
        }

        // Without main there is no published text to inherit a slug lock from,
        // so the restored draft is checked as a new article, not as an edit
        // of the current draft, whose publishedOnce may be the thing removed.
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

        const headOid = await saveDraft(input.id, loaded, {
          subject: `Restore ${input.id}`,
          actor: principal.actor,
          text,
          restoredFrom: version.commit,
        });
        return { ...restored, revision: draftRevision(headOid) };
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
        });
        assertPublishable(preparation);

        // Referenced assets go public before main moves, so the deploy never
        // starts against images that are not public yet (ADR-083).
        const { assertStillProtected } = await copyPublicationAssets(
          referencedAssetKeys({
            id: input.id,
            body: current.body,
            frontmatterRaw: preparation.frontmatterRaw,
          }),
        );

        const text = joinArticleFile(preparation.frontmatterRaw, current.body);
        // Closing the lifecycle first gives the publish commit its trailer and
        // the history ref its head (ADR-055, ADR-082).
        let lifecycleId: string | null = null;
        let historyOid: string | undefined;
        if (stored.draft) {
          const ensured = await ensureLifecycle(input.id, stored.draft);
          lifecycleId = ensured.lifecycleId;
          historyOid = ensured.headOid;
        }

        const publishOid = await gateway.createCommit({
          parentOid: mainOid,
          message: contentCommitMessage(
            {
              subject: `content(${current.type}): publish ${current.slug}`,
              actor: principal.actor,
              text,
            },
            lifecycleId,
          ),
          files: [{ path: input.id, text }],
        });

        const updates: RefUpdate[] = [{ name: MAIN_REF, beforeOid: mainOid, afterOid: publishOid }];
        if (stored.draft && historyOid !== undefined && lifecycleId !== null) {
          updates.push(
            {
              name: historyRefName(input.id, lifecycleId),
              beforeOid: ZERO_OID,
              afterOid: historyOid,
            },
            { name: draftRefName(input.id), beforeOid: stored.draft.headOid, afterOid: ZERO_OID },
          );
        }
        assertStillProtected();
        await applyRefUpdates(input.id, updates);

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
        // The state check comes before the revision, as with discarding (ADR-061).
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
              text,
            },
            null,
          ),
          files: [{ path: input.id, text }],
        });
        // Main alone moves; a draft keeps editing against the unpublished text (ADR-055).
        await applyRefUpdates(input.id, [
          { name: MAIN_REF, beforeOid: mainOid, afterOid: commitOid },
        ]);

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

        // The history head is the draft's lifecycle when there is a draft,
        // else an empty lifecycle commit on main, exactly as ensureLifecycle
        // treats a head the CMS did not write (ADR-061, ADR-082).
        const ensured = article.draft
          ? await ensureLifecycle(input.id, article.draft)
          : await ensureLifecycle(input.id, { headOid: mainOid, lifecycleId: null });

        const commitOid = await gateway.createCommit({
          parentOid: mainOid,
          message: contentCommitMessage(
            {
              subject: `content(${article.main.doc.type}): delete ${article.main.doc.slug}`,
              actor: principal.actor,
              text: "",
            },
            null,
          ),
          files: [{ path: input.id, text: null }],
        });

        const updates: RefUpdate[] = [
          { name: MAIN_REF, beforeOid: mainOid, afterOid: commitOid },
          {
            name: historyRefName(input.id, ensured.lifecycleId),
            beforeOid: ZERO_OID,
            afterOid: ensured.headOid,
          },
        ];
        if (article.draft) {
          updates.push({
            name: draftRefName(input.id),
            beforeOid: article.draft.headOid,
            afterOid: ZERO_OID,
          });
        }
        await applyRefUpdates(input.id, updates);

        return { id: input.id, commitSha: commitOid };
      });
    },
  };
}
