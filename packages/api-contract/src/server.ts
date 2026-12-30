import { zValidator } from "@hono/zod-validator";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { MAX_ASSET_UPLOAD_BYTES } from "./assets";
import {
  CMS_API_VERSION,
  CMS_API_VERSION_HEADER,
  CMS_CLIENT_API_VERSION_HEADER,
  CMS_CONTENT_SHA256_HEADER,
  type CmsActorType,
} from "./constants";
import { CmsApiHttpError, createApiErrorBody } from "./errors";
import {
  type ArticleDocument,
  type ArticleListItem,
  type ArticleSummary,
  type ArticleSyncState,
  type ArticleVersion,
  type CreateArticleInput,
  createArticleInputSchema,
  type DiscardDraftInput,
  type DiscardDraftResult,
  discardDraftInputSchema,
  type DuplicateArticleInput,
  duplicateArticleInputSchema,
  createHealthResponse,
  type GetArticleQuery,
  getArticleQuerySchema,
  type GetAssetQuery,
  getAssetQuerySchema,
  type GetHistoryQuery,
  getHistoryQuerySchema,
  type GetVersionQuery,
  getVersionQuerySchema,
  type LifecycleSummary,
  type ListArticlesMeta,
  type ListArticlesQuery,
  listArticlesQuerySchema,
  type ListBacklinksQuery,
  listBacklinksQuerySchema,
  linkTitleQuerySchema,
  type ListVersionsQuery,
  listVersionsQuerySchema,
  type DeleteArticleInput,
  deleteArticleInputSchema,
  type DeleteArticleResult,
  type DeployStatusResult,
  type GetDeployStatusQuery,
  getDeployStatusQuerySchema,
  type GetPublicationCheckQuery,
  getPublicationCheckQuerySchema,
  type PublishArticleInput,
  publishArticleInputSchema,
  type PublicationCheckResult,
  type RestoreVersionInput,
  restoreVersionInputSchema,
  type AssetUploadResult,
  type DeleteAssetQuery,
  deleteAssetQuerySchema,
  type DeleteAssetResult,
  type IndexedAsset,
  type ListAssetsQuery,
  listAssetsQuerySchema,
  type PublishResult,
  type UnpublishArticleInput,
  unpublishArticleInputSchema,
  type UnpublishResult,
  type RebuildAssetIndexResult,
  type SettingsDocument,
  type UpdateSettingsInput,
  updateSettingsInputSchema,
  uploadAssetQuerySchema,
  type UpdateArticleInput,
  updateArticleInputSchema,
  type VersionSummary,
} from "./schemas";

export interface CmsApiPrincipal {
  actor: CmsActorType;
  email: string;
  aud: string;
}

export interface CmsApiVariables {
  principal: CmsApiPrincipal;
}

export interface CmsApiEnv {
  Variables: CmsApiVariables;
}

export interface CmsApiAuthHooks {
  authenticate: MiddlewareHandler<CmsApiEnv>;
  enforceOrigin: MiddlewareHandler<CmsApiEnv>;
  requireActor: (allowed: readonly CmsActorType[]) => MiddlewareHandler<CmsApiEnv>;
}

export interface AssetDownload {
  body: ReadableStream<Uint8Array>;
  contentType: string;
  etag?: string;
}

export interface UploadAssetInput {
  articleId: string;
  contentType: string | null;
  idempotencyKey: string | null;
  body?: Uint8Array;
  stream?: ReadableStream<Uint8Array> | null;
  /** The declared `Content-Length` for a streamed video body, or `null` when absent/invalid. */
  contentLength?: number | null;
  contentSha256?: string | null;
}

export interface CmsApiHandlers {
  listArticles(
    principal: CmsApiPrincipal,
    query: ListArticlesQuery,
  ): Promise<{ items: ArticleListItem[]; meta: ListArticlesMeta }>;
  getSyncState(principal: CmsApiPrincipal): Promise<ArticleSyncState>;
  getArticle(principal: CmsApiPrincipal, query: GetArticleQuery): Promise<ArticleDocument>;
  listBacklinks(principal: CmsApiPrincipal, query: ListBacklinksQuery): Promise<ArticleSummary[]>;
  createArticle(principal: CmsApiPrincipal, input: CreateArticleInput): Promise<ArticleDocument>;
  duplicateArticle(
    principal: CmsApiPrincipal,
    input: DuplicateArticleInput,
  ): Promise<ArticleDocument>;
  updateArticle(principal: CmsApiPrincipal, input: UpdateArticleInput): Promise<ArticleDocument>;
  publishArticle(principal: CmsApiPrincipal, input: PublishArticleInput): Promise<PublishResult>;
  /** Runs the publish transition and validation without writing (ADR-082, ADR-083). Web only. */
  getPublicationCheck(
    principal: CmsApiPrincipal,
    query: GetPublicationCheckQuery,
  ): Promise<PublicationCheckResult>;
  /** The deploy state of one pushed commit, read from GitHub Actions without storing it (ADR-083). Web only. */
  getDeployStatus(
    principal: CmsApiPrincipal,
    query: GetDeployStatusQuery,
  ): Promise<DeployStatusResult>;
  /** Unpublishes the main version only; a draft is left alone (ADR-082). Web only. */
  unpublishArticle(
    principal: CmsApiPrincipal,
    input: UnpublishArticleInput,
  ): Promise<UnpublishResult>;
  /** Deletes the main file and keeps its text in a history ref (ADR-082). Web only. */
  deleteArticle(
    principal: CmsApiPrincipal,
    input: DeleteArticleInput,
  ): Promise<DeleteArticleResult>;
  discardDraft(principal: CmsApiPrincipal, input: DiscardDraftInput): Promise<DiscardDraftResult>;
  /** Lifecycles of one article, newest first: the editing draft, then the discarded ones (ADR-061). */
  listHistory(principal: CmsApiPrincipal, query: GetHistoryQuery): Promise<LifecycleSummary[]>;
  /** Versions of one lifecycle, newest first. */
  listVersions(principal: CmsApiPrincipal, query: ListVersionsQuery): Promise<VersionSummary[]>;
  getVersion(principal: CmsApiPrincipal, query: GetVersionQuery): Promise<ArticleVersion>;
  restoreVersion(principal: CmsApiPrincipal, input: RestoreVersionInput): Promise<ArticleDocument>;
  /**
   * Stores one converted image in the private bucket (ADR-068).
   * `created` is false when the same operation was already stored, or is completed by this call.
   */
  uploadAsset(
    principal: CmsApiPrincipal,
    input: UploadAssetInput,
  ): Promise<AssetUploadResult & { created: boolean }>;
  /**
   * Reads one private asset back as a stream (ADR-069).
   * The store rejects keys no upload created, so records never leave the bucket.
   */
  getAsset(principal: CmsApiPrincipal, query: GetAssetQuery): Promise<AssetDownload>;
  listAssets(principal: CmsApiPrincipal, query: ListAssetsQuery): Promise<IndexedAsset[]>;
  /** Indexed draft assets no current article references (ADR-072). Web only. */
  listOrphanAssets(principal: CmsApiPrincipal): Promise<IndexedAsset[]>;
  /** Deletes one unreferenced asset's body and index row (ADR-072). Web only. */
  deleteAsset(principal: CmsApiPrincipal, query: DeleteAssetQuery): Promise<DeleteAssetResult>;
  /** Rebuilds the draft index scope from R2 (ADR-072). Web only. */
  rebuildAssetIndex(principal: CmsApiPrincipal): Promise<RebuildAssetIndexResult>;
  getSettings(principal: CmsApiPrincipal): Promise<SettingsDocument>;
  /** Saves the synced settings. Web only (ADR-066, ADR-073). */
  updateSettings(principal: CmsApiPrincipal, input: UpdateSettingsInput): Promise<SettingsDocument>;
}

export interface CreateCmsApiAppOptions {
  hooks: CmsApiAuthHooks;
  handlers: CmsApiHandlers;
  fetchLinkTitle?: (url: string) => Promise<string | null>;
}

const validationHook = (
  result: {
    success: boolean;
    error?: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> };
  },
  c: { json: (data: unknown, status?: ContentfulStatusCode) => Response },
) => {
  if (result.success) {
    return;
  }
  const issues = result.error?.issues ?? [];
  const hasInvalidArticleId = issues.some(
    (issue) => issue.path.includes("id") || issue.path.includes("articleId"),
  );
  const firstMessage = issues[0]?.message ?? "Request validation failed.";
  const code = hasInvalidArticleId ? "INVALID_ARTICLE_ID" : "VALIDATION_ERROR";
  const hint = hasInvalidArticleId
    ? "Use a repository-relative article ID such as blog/<slug>.md, product/<slug>.md, or about.md."
    : "Check the request parameters and payload schema.";

  return c.json(
    createApiErrorBody(code, firstMessage, hint, {
      issues: issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.message,
      })),
    }),
    400,
  );
};

// The update route takes up to 1,100,000 UTF-16 units of text, and JSON can spend six bytes
// on each when it is escaped as `\uXXXX` (RFC 8259 section 7).
const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;

const jsonBodyLimit = bodyLimit({
  maxSize: MAX_JSON_BODY_BYTES,
  onError: (c) =>
    c.json(
      createApiErrorBody(
        "PAYLOAD_TOO_LARGE",
        "The request body is too large.",
        `Send a JSON body of at most ${MAX_JSON_BODY_BYTES} bytes.`,
      ),
      413,
    ),
});

function imageTooLargeError(): CmsApiHttpError {
  return new CmsApiHttpError(413, "PAYLOAD_TOO_LARGE", "The uploaded image is too large.", {
    hint: `Send an image of at most ${MAX_ASSET_UPLOAD_BYTES} bytes.`,
  });
}

async function readImageBodyBounded(request: Request): Promise<Uint8Array> {
  const lengthHeader = request.headers.get("content-length")?.trim() ?? null;
  if (
    lengthHeader !== null &&
    /^\d+$/.test(lengthHeader) &&
    Number(lengthHeader) > MAX_ASSET_UPLOAD_BYTES
  ) {
    throw imageTooLargeError();
  }
  if (!request.body) {
    return new Uint8Array();
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > MAX_ASSET_UPLOAD_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw imageTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export function createCmsApiApp({ hooks, handlers, fetchLinkTitle }: CreateCmsApiAppOptions) {
  const { authenticate, enforceOrigin, requireActor } = hooks;

  const app = new Hono<CmsApiEnv>()
    .basePath("/api")
    .use("*", async (c, next) => {
      c.header(CMS_API_VERSION_HEADER, CMS_API_VERSION);
      const clientVersion = c.req.header(CMS_CLIENT_API_VERSION_HEADER);
      if (clientVersion !== undefined && clientVersion !== CMS_API_VERSION) {
        return c.json(
          createApiErrorBody(
            "INCOMPATIBLE_API_VERSION",
            `Client API version "${clientVersion}" is incompatible with server version "${CMS_API_VERSION}".`,
            "Update your CLI or reload the Web UI to match the current API version.",
          ),
          426,
        );
      }
      await next();
      c.header(CMS_API_VERSION_HEADER, CMS_API_VERSION);
    })
    .onError((err, c) => {
      c.header(CMS_API_VERSION_HEADER, CMS_API_VERSION);
      if (err instanceof CmsApiHttpError) {
        return c.json(err.toBody(), err.status);
      }
      if (err instanceof HTTPException) {
        const status = err.status as ContentfulStatusCode;
        if (status === 400) {
          return c.json(
            createApiErrorBody(
              "VALIDATION_ERROR",
              "Malformed request body.",
              "Send valid JSON matching the endpoint schema.",
            ),
            400,
          );
        }
        return c.json(
          createApiErrorBody("INTERNAL_ERROR", "Request processing failed."),
          status >= 400 && status < 600 ? status : 500,
        );
      }
      return c.json(
        createApiErrorBody(
          "INTERNAL_ERROR",
          "An unexpected internal error occurred.",
          "Retry the request or inspect server logs without exposing secrets.",
        ),
        500,
      );
    })
    .get("/health", (c) => {
      return c.json({ data: createHealthResponse() }, 200);
    })
    .get("/session", authenticate, enforceOrigin, requireActor(["web", "cli"]), (c) => {
      const principal = c.get("principal");
      return c.json(
        {
          data: {
            actor: principal.actor,
            email: principal.email,
            apiVersion: CMS_API_VERSION,
          },
        },
        200,
      );
    })
    .get(
      "/articles",
      authenticate,
      enforceOrigin,
      requireActor(["web", "cli"]),
      zValidator("query", listArticlesQuerySchema, validationHook),
      (c, next) => (c.req.valid("query").removed ? requireActor(["web"])(c, next) : next()),
      async (c) => {
        const principal = c.get("principal");
        const query = c.req.valid("query");
        const result = await handlers.listArticles(principal, query);
        return c.json({ data: result.items, meta: result.meta }, 200);
      },
    )
    .get(
      "/articles/sync-state",
      authenticate,
      enforceOrigin,
      requireActor(["web", "cli"]),
      async (c) => {
        const principal = c.get("principal");
        const state = await handlers.getSyncState(principal);
        return c.json({ data: state }, 200);
      },
    )
    .get(
      "/articles/item",
      authenticate,
      enforceOrigin,
      requireActor(["web", "cli"]),
      zValidator("query", getArticleQuerySchema, validationHook),
      async (c) => {
        const principal = c.get("principal");
        const query = c.req.valid("query");
        const article = await handlers.getArticle(principal, query);
        return c.json({ data: article }, 200);
      },
    )
    .get(
      "/articles/backlinks",
      authenticate,
      enforceOrigin,
      requireActor(["web", "cli"]),
      zValidator("query", listBacklinksQuerySchema, validationHook),
      async (c) => {
        const principal = c.get("principal");
        const query = c.req.valid("query");
        const backlinks = await handlers.listBacklinks(principal, query);
        return c.json({ data: backlinks }, 200);
      },
    )
    .post(
      "/articles",
      authenticate,
      enforceOrigin,
      requireActor(["web", "cli"]),
      jsonBodyLimit,
      zValidator("json", createArticleInputSchema, validationHook),
      async (c) => {
        const principal = c.get("principal");
        const input = c.req.valid("json");
        const article = await handlers.createArticle(principal, input);
        return c.json({ data: article }, 201);
      },
    )
    .post(
      "/articles/duplicate",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      jsonBodyLimit,
      zValidator("json", duplicateArticleInputSchema, validationHook),
      async (c) => {
        const article = await handlers.duplicateArticle(c.get("principal"), c.req.valid("json"));
        return c.json({ data: article }, 201);
      },
    )
    .patch(
      "/articles/item",
      authenticate,
      enforceOrigin,
      requireActor(["web", "cli"]),
      jsonBodyLimit,
      zValidator("json", updateArticleInputSchema, validationHook),
      (c, next) =>
        c.req.valid("json").frontmatterRaw === undefined ? next() : requireActor(["web"])(c, next),
      async (c) => {
        const principal = c.get("principal");
        const input = c.req.valid("json");
        const article = await handlers.updateArticle(principal, input);
        return c.json({ data: article }, 200);
      },
    )
    .post(
      "/articles/publish",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      jsonBodyLimit,
      zValidator("json", publishArticleInputSchema, validationHook),
      async (c) => {
        const principal = c.get("principal");
        const input = c.req.valid("json");
        const result = await handlers.publishArticle(principal, input);
        return c.json({ data: result }, 200);
      },
    )
    .get(
      "/articles/publication-check",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      zValidator("query", getPublicationCheckQuerySchema, validationHook),
      async (c) => {
        const result = await handlers.getPublicationCheck(c.get("principal"), c.req.valid("query"));
        return c.json({ data: result }, 200);
      },
    )
    .get(
      "/articles/deploy-status",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      zValidator("query", getDeployStatusQuerySchema, validationHook),
      async (c) => {
        const result = await handlers.getDeployStatus(c.get("principal"), c.req.valid("query"));
        return c.json({ data: result }, 200);
      },
    )
    .post(
      "/articles/unpublish",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      jsonBodyLimit,
      zValidator("json", unpublishArticleInputSchema, validationHook),
      async (c) => {
        const result = await handlers.unpublishArticle(c.get("principal"), c.req.valid("json"));
        return c.json({ data: result }, 200);
      },
    )
    .post(
      "/articles/delete",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      jsonBodyLimit,
      zValidator("json", deleteArticleInputSchema, validationHook),
      async (c) => {
        const result = await handlers.deleteArticle(c.get("principal"), c.req.valid("json"));
        return c.json({ data: result }, 200);
      },
    )
    .post(
      "/articles/discard",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      jsonBodyLimit,
      zValidator("json", discardDraftInputSchema, validationHook),
      async (c) => {
        const principal = c.get("principal");
        const input = c.req.valid("json");
        const result = await handlers.discardDraft(principal, input);
        return c.json({ data: result }, 200);
      },
    )
    .get(
      "/articles/history",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      zValidator("query", getHistoryQuerySchema, validationHook),
      async (c) => {
        const lifecycles = await handlers.listHistory(c.get("principal"), c.req.valid("query"));
        return c.json({ data: lifecycles }, 200);
      },
    )
    .get(
      "/articles/history/versions",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      zValidator("query", listVersionsQuerySchema, validationHook),
      async (c) => {
        const versions = await handlers.listVersions(c.get("principal"), c.req.valid("query"));
        return c.json({ data: versions }, 200);
      },
    )
    .get(
      "/articles/version",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      zValidator("query", getVersionQuerySchema, validationHook),
      async (c) => {
        const version = await handlers.getVersion(c.get("principal"), c.req.valid("query"));
        return c.json({ data: version }, 200);
      },
    )
    .post(
      "/articles/restore",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      jsonBodyLimit,
      zValidator("json", restoreVersionInputSchema, validationHook),
      async (c) => {
        const article = await handlers.restoreVersion(c.get("principal"), c.req.valid("json"));
        return c.json({ data: article }, 200);
      },
    )
    .post(
      "/assets",
      authenticate,
      enforceOrigin,
      requireActor(["web", "cli"]),
      zValidator("query", uploadAssetQuerySchema, validationHook),
      async (c) => {
        const { articleId } = c.req.valid("query");
        const contentType = c.req.header("content-type") ?? null;
        const idempotencyKey = c.req.header("idempotency-key") ?? null;
        // R2's `put` needs the declared length of a streamed body (ADR-080).
        if (contentType?.trim().toLowerCase() === "video/mp4") {
          const lengthHeader = c.req.header("content-length")?.trim() ?? null;
          const contentLength =
            lengthHeader !== null && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
          const result = await handlers.uploadAsset(c.get("principal"), {
            articleId,
            contentType,
            idempotencyKey,
            stream: c.req.raw.body,
            contentLength,
            contentSha256: c.req.header(CMS_CONTENT_SHA256_HEADER) ?? null,
          });
          return c.json({ data: { key: result.key } }, result.created ? 201 : 200);
        }
        const body = await readImageBodyBounded(c.req.raw);
        const result = await handlers.uploadAsset(c.get("principal"), {
          articleId,
          contentType,
          idempotencyKey,
          body,
        });
        return c.json({ data: { key: result.key } }, result.created ? 201 : 200);
      },
    )
    .get(
      "/assets",
      authenticate,
      enforceOrigin,
      requireActor(["web", "cli"]),
      zValidator("query", getAssetQuerySchema, validationHook),
      async (c) => {
        const asset = await handlers.getAsset(c.get("principal"), c.req.valid("query"));
        return c.body(asset.body, 200, {
          "Content-Type": asset.contentType,
          ...(asset.etag ? { ETag: asset.etag } : {}),
          // `private` keeps shared caches out of it (ADR-069).
          "Cache-Control": "private, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          // The cookie would authenticate a cross-site <img> too; this stops
          // other origins from embedding a private asset (ADR-069).
          "Cross-Origin-Resource-Policy": "same-origin",
        });
      },
    )
    .get(
      "/assets/list",
      authenticate,
      enforceOrigin,
      requireActor(["web", "cli"]),
      zValidator("query", listAssetsQuerySchema, validationHook),
      async (c) => {
        const assets = await handlers.listAssets(c.get("principal"), c.req.valid("query"));
        return c.json({ data: assets }, 200);
      },
    )
    .get("/assets/orphans", authenticate, enforceOrigin, requireActor(["web"]), async (c) => {
      const orphans = await handlers.listOrphanAssets(c.get("principal"));
      return c.json({ data: orphans }, 200);
    })
    .delete(
      "/assets",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      zValidator("query", deleteAssetQuerySchema, validationHook),
      async (c) => {
        const result = await handlers.deleteAsset(c.get("principal"), c.req.valid("query"));
        return c.json({ data: result }, 200);
      },
    )
    .post(
      "/assets/index/rebuild",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      async (c) => {
        const result = await handlers.rebuildAssetIndex(c.get("principal"));
        return c.json({ data: result }, 200);
      },
    )
    .get("/settings", authenticate, enforceOrigin, requireActor(["web", "cli"]), async (c) => {
      const settings = await handlers.getSettings(c.get("principal"));
      return c.json({ data: settings }, 200);
    })
    .put(
      "/settings",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      jsonBodyLimit,
      zValidator("json", updateSettingsInputSchema, validationHook),
      async (c) => {
        const settings = await handlers.updateSettings(c.get("principal"), c.req.valid("json"));
        return c.json({ data: settings }, 200);
      },
    )
    .get(
      "/link-title",
      authenticate,
      enforceOrigin,
      requireActor(["web"]),
      zValidator("query", linkTitleQuerySchema, validationHook),
      async (c) => {
        const { url } = c.req.valid("query");
        let title: string | null = null;
        if (fetchLinkTitle) {
          try {
            title = await fetchLinkTitle(url);
          } catch {
            title = null;
          }
        }
        return c.json({ data: { title } }, 200);
      },
    )
    .notFound((c) => {
      return c.json(
        createApiErrorBody(
          "NOT_FOUND",
          "API endpoint not found.",
          "Verify the endpoint path and HTTP method.",
        ),
        404,
      );
    });

  return app;
}

export type CmsApiAppType = ReturnType<typeof createCmsApiApp>;
