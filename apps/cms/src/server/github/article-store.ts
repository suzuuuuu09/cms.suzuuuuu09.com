// Articles on GitHub: main holds published state, `refs/heads/draft/<id>` holds
// one draft lifecycle per article (ADR-055, ADR-059).
import {
  type ArticleDocument,
  type ArticleSummary,
  type ArticleSyncState,
  buildNewArticle,
  CmsApiHttpError,
  type CmsActorType,
  type CreateArticleInput,
  type DiscardDraftInput,
  type DiscardDraftResult,
  type GetArticleQuery,
  type ListArticlesMeta,
  type ListArticlesQuery,
  type ListBacklinksQuery,
  type PublishResult,
  readFrontmatter,
  type UpdateArticleInput,
  validateArticleId,
} from "@cms/api-contract/schemas";
import type { CmsApiHandlers, CmsApiPrincipal } from "@cms/api-contract/server";
import {
  applyUpdate,
  assertCreatable,
  findBacklinks,
  joinArticleFile,
  listPage,
  noDraft,
  notFound,
  revisionConflict,
  splitArticleFile,
  statusFromMain,
  summaryFields,
} from "../articles";
import { type ArticleFile, GitHubError, type GitHubGateway, type RefUpdate } from "./gateway";
import {
  createLifecycleId,
  decodeArticleIdFromRef,
  draftRefName,
  historyRefName,
  LIFECYCLE_TRAILER,
  lifecycleCommitMessage,
  lifecycleIdOf,
  ZERO_OID,
} from "./ref-names";

export const ACTOR_TRAILER = "CMS-Actor";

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

export interface GitHubArticleStoreOptions {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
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
function contentCommitMessage(subject: string, actor: CmsActorType, lifecycleId: string | null) {
  const trailers = [`${ACTOR_TRAILER}: ${actor}`];
  if (lifecycleId !== null) {
    trailers.push(`${LIFECYCLE_TRAILER}: ${lifecycleId}`);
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

type FileMetadata = Pick<
  ArticleDocument,
  "status" | "hasDraft" | "revision" | "updatedAt" | "updatedBy" | "ref"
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
  {
    now = () => new Date(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  }: GitHubArticleStoreOptions = {},
): CmsApiHandlers {
  function mainEntry(id: string, file: ArticleFile, commitOid: string, committedDate: string) {
    const doc = documentFromFile(id, file, (frontmatterRaw) => ({
      status: statusFromMain(frontmatterRaw),
      hasDraft: false,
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

  function currentDocuments(articles: Map<string, StoredArticle>): ArticleDocument[] {
    return Array.from(articles.values())
      .map((stored) => stored.draft?.doc ?? stored.main?.doc)
      .filter((doc): doc is ArticleDocument => doc !== undefined);
  }

  /** The lifecycle commit (ADR-055) then the content commit; returns the content commit. */
  async function startDraft(
    id: string,
    mainOid: string,
    subject: string,
    actor: CmsActorType,
    text: string,
  ) {
    const lifecycleId = createLifecycleId(now());
    const lifecycleOid = await gateway.createCommit({
      parentOid: mainOid,
      message: lifecycleCommitMessage(id, lifecycleId),
      files: [],
    });
    return gateway.createCommit({
      parentOid: lifecycleOid,
      message: contentCommitMessage(subject, actor, lifecycleId),
      files: [{ path: id, text }],
    });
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

        const delay = RETRY_DELAYS_MS[attempt];
        if (delay === undefined) {
          throw new GitHubError("unavailable", error.message, error.retryAfterSeconds);
        }
        await sleep(delay);
      }
    }
  }

  return {
    listArticles(
      _principal: CmsApiPrincipal,
      query: ListArticlesQuery,
    ): Promise<{ items: ArticleSummary[]; meta: ListArticlesMeta }> {
      return translateErrors(async () => {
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
        const existing = Array.from(articles.values()).flatMap((stored) =>
          [stored.main?.doc, stored.draft?.doc].filter((doc) => doc !== undefined),
        );
        const id = assertCreatable(existing, input);

        const { frontmatterRaw, body } = buildNewArticle(input);
        const headOid = await startDraft(
          id,
          mainOid,
          `Create ${id}`,
          principal.actor,
          joinArticleFile(frontmatterRaw, body),
        );
        // A zero beforeOid also refuses a draft another device created meanwhile.
        await applyRefUpdates(id, [
          { name: draftRefName(id), beforeOid: ZERO_OID, afterOid: headOid },
        ]);

        return {
          id,
          type: input.type,
          ...summaryFields(frontmatterRaw, input.slug),
          status: "draft",
          hasDraft: true,
          revision: draftRevision(headOid),
          updatedAt: now().toISOString(),
          updatedBy: principal.actor,
          body,
          frontmatterRaw,
          ref: "draft",
        };
      });
    },

    updateArticle(principal: CmsApiPrincipal, input: UpdateArticleInput): Promise<ArticleDocument> {
      return translateErrors(async () => {
        const { article, mainOid } = await loadOne(input.id);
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

        const subject = `Update ${input.id}`;
        const text = joinArticleFile(next.frontmatterRaw, next.body);
        const name = draftRefName(input.id);

        let headOid: string;
        if (article.draft) {
          headOid = await gateway.createCommit({
            parentOid: article.draft.headOid,
            message: contentCommitMessage(subject, principal.actor, article.draft.lifecycleId),
            files: [{ path: input.id, text }],
          });
          await applyRefUpdates(input.id, [
            { name, beforeOid: article.draft.headOid, afterOid: headOid },
          ]);
        } else {
          // Based on the main commit the revision's blob was read from, so the draft starts from what the editor saw.
          headOid = await startDraft(input.id, mainOid, subject, principal.actor, text);
          await applyRefUpdates(input.id, [{ name, beforeOid: ZERO_OID, afterOid: headOid }]);
        }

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
        let { lifecycleId } = article.draft;
        let historyOid = headOid;
        // A head the CMS did not write has no lifecycle. A marker commit on top
        // gives it one, so the history keeps a boundary for its versions (ADR-061).
        if (lifecycleId === null) {
          lifecycleId = createLifecycleId(now());
          historyOid = await gateway.createCommit({
            parentOid: headOid,
            message: lifecycleCommitMessage(input.id, lifecycleId),
            files: [],
          });
        }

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

    async publishArticle(): Promise<PublishResult> {
      throw new CmsApiHttpError(
        501,
        "NOT_IMPLEMENTED",
        "Publishing to GitHub is not available yet.",
        {
          hint: "Publishing arrives in Phase 5.",
        },
      );
    },
  };
}
