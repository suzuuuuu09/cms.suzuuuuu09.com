import { z } from "zod";
import {
  ARTICLE_TYPES,
  type ArticleType,
  articleIdSchema,
  getArticleTypeFromId,
  MANAGED_FIXED_PAGES,
  slugSchema,
  validateArticleId,
} from "./article-id";
import { CMS_ACTOR_TYPES, CMS_API_VERSION } from "./constants";
import { BLOG_CATEGORIES } from "./frontmatter";

export * from "./article-id";
export * from "./article-references";
export * from "./article-search";
export * from "./article-template";
export * from "./constants";
export * from "./errors";
export * from "./frontmatter";
export * from "./settings";

export const articleTypeSchema = z.enum(ARTICLE_TYPES);
export const creatableArticleTypeSchema = z.enum(["blog", "product"]);
export type CreatableArticleType = z.infer<typeof creatableArticleTypeSchema>;

export const articleStatusSchema = z.enum(["draft", "published", "unpublished"]);
export type ArticleStatus = z.infer<typeof articleStatusSchema>;

export const actorTypeSchema = z.enum(CMS_ACTOR_TYPES);

export const healthDataSchema = z.object({
  status: z.literal("ok"),
  apiVersion: z.string(),
});
export type HealthData = z.infer<typeof healthDataSchema>;

export const sessionDataSchema = z.object({
  actor: actorTypeSchema,
  email: z.string(),
  apiVersion: z.string(),
});
export type SessionData = z.infer<typeof sessionDataSchema>;

export const articleSummarySchema = z.object({
  id: articleIdSchema,
  type: articleTypeSchema,
  slug: z.string(),
  title: z.string(),
  tags: z.array(z.string()),
  status: articleStatusSchema,
  hasDraft: z.boolean(),
  /** Whether an article file exists on main (ADR-082); a draft-only article is not deletable. */
  onMain: z.boolean(),
  revision: z.string().min(1),
  updatedAt: z.string(),
  updatedBy: actorTypeSchema,
});
export type ArticleSummary = z.infer<typeof articleSummarySchema>;

export const articleSyncStateSchema = z.object({
  mainVersion: z.string().min(1),
  drafts: z.record(z.string(), z.string().min(1)),
});
export type ArticleSyncState = z.infer<typeof articleSyncStateSchema>;

export const articleRefSchema = z.enum(["draft", "main"]);
export type ArticleRef = z.infer<typeof articleRefSchema>;

export const articleDocumentSchema = articleSummarySchema.extend({
  body: z.string(),
  /** YAML between the `---` fences; the source of truth for every frontmatter field (ADR-053). */
  frontmatterRaw: z.string(),
  ref: articleRefSchema,
});
export type ArticleDocument = z.infer<typeof articleDocumentSchema>;

export const listArticlesQuerySchema = z.object({
  query: z.string().max(200).optional(),
  type: articleTypeSchema.optional(),
  tag: z.string().max(100).optional(),
  status: articleStatusSchema.optional(),
  /** Whether a draft is being worked on, published or not; `status` alone cannot tell (ADR-121). */
  hasDraft: z.stringbool().optional(),
  /** Lists removed articles instead: IDs with history but no draft or main file (ADR-061). Web only. */
  removed: z.stringbool().optional(),
  /** Adds each article's body, so the web list can search it without another request (ADR-109). */
  includeBody: z.stringbool().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
});
export type ListArticlesQuery = z.infer<typeof listArticlesQuerySchema>;

export const listArticlesMetaSchema = z.object({
  total: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});
export type ListArticlesMeta = z.infer<typeof listArticlesMetaSchema>;

export const getArticleQuerySchema = z.object({
  id: articleIdSchema,
  ref: articleRefSchema.default("draft"),
});
export type GetArticleQuery = z.infer<typeof getArticleQuerySchema>;

export const listBacklinksQuerySchema = z.object({
  id: articleIdSchema,
});
export type ListBacklinksQuery = z.infer<typeof listBacklinksQuerySchema>;

const descriptionSchema = z.string().max(1_000);
const categorySchema = z.enum(BLOG_CATEGORIES);
const emojiSchema = z.string().max(50);

const FIELD_TYPES = {
  slug: ["blog", "product"],
  tags: ["blog", "product"],
  description: ["blog", "product"],
  category: ["blog"],
  emoji: ["blog"],
} as const satisfies Record<string, readonly ArticleType[]>;

/** Keeps a single-field edit from adding a field the article's type does not have (ADR-064). */
function rejectFieldsOfOtherTypes(
  type: ArticleType,
  data: Partial<Record<keyof typeof FIELD_TYPES, unknown>>,
  ctx: z.RefinementCtx,
) {
  for (const [field, types] of Object.entries(FIELD_TYPES)) {
    const isSent = data[field as keyof typeof FIELD_TYPES] !== undefined;
    if (isSent && !(types as readonly ArticleType[]).includes(type)) {
      ctx.addIssue({
        code: "custom",
        path: [field],
        message: `${field} cannot be set on a ${type} article.`,
      });
    }
  }
}

export const createArticleInputSchema = z
  .object({
    type: creatableArticleTypeSchema,
    slug: slugSchema,
    title: z.string().max(300).optional(),
    tags: z.array(z.string().min(1).max(100)).max(50).optional(),
    description: descriptionSchema.optional(),
    category: categorySchema.optional(),
    emoji: emojiSchema.optional(),
    body: z.string().max(1_000_000).optional(),
  })
  .superRefine((data, ctx) => rejectFieldsOfOtherTypes(data.type, data, ctx));
export type CreateArticleInput = z.infer<typeof createArticleInputSchema>;

export const duplicateArticleInputSchema = z.object({
  id: articleIdSchema,
  revision: z.string().min(1, "Revision is required."),
  slug: slugSchema,
  /** Omitted to keep the source's title as written; an empty one leaves it blank. */
  title: z.string().max(300).optional(),
});
export type DuplicateArticleInput = z.infer<typeof duplicateArticleInputSchema>;

/** `null` blanks a field. */
export const updateArticleInputSchema = z
  .object({
    id: articleIdSchema,
    revision: z.string().min(1, "Revision is required."),
    title: z.string().max(300).nullable().optional(),
    slug: slugSchema.optional(),
    tags: z.array(z.string().min(1).max(100)).max(50).optional(),
    clearTags: z.boolean().optional(),
    description: descriptionSchema.nullable().optional(),
    category: categorySchema.nullable().optional(),
    emoji: emojiSchema.nullable().optional(),
    /** Web only: it can rewrite the fields publishing sets (ADR-064). */
    frontmatterRaw: z.string().max(100_000).optional(),
    body: z.string().max(1_000_000).optional(),
  })
  .superRefine((data, ctx) => {
    const editsSingleFields =
      data.title !== undefined ||
      data.slug !== undefined ||
      data.tags !== undefined ||
      data.clearTags === true ||
      data.description !== undefined ||
      data.category !== undefined ||
      data.emoji !== undefined;
    if (data.frontmatterRaw !== undefined && editsSingleFields) {
      ctx.addIssue({
        code: "custom",
        path: ["frontmatterRaw"],
        message: "Send either frontmatterRaw or single fields, not both.",
      });
    }
    if (data.tags !== undefined && data.clearTags === true) {
      ctx.addIssue({
        code: "custom",
        path: ["tags"],
        message: "tags and clearTags=true are mutually exclusive.",
      });
    }

    const type = getArticleTypeFromId(data.id);
    if (type) {
      const tags = data.tags ?? (data.clearTags ? [] : undefined);
      rejectFieldsOfOtherTypes(type, { ...data, tags }, ctx);
    }
  });
export type UpdateArticleInput = z.infer<typeof updateArticleInputSchema>;

export const publishArticleInputSchema = z.object({
  id: articleIdSchema,
  revision: z.string().min(1, "Revision is required."),
});
export type PublishArticleInput = z.infer<typeof publishArticleInputSchema>;

export const publishResultSchema = z.object({
  id: articleIdSchema,
  status: z.literal("published"),
  publishedAt: z.string(),
  commitSha: z.string(),
});
export type PublishResult = z.infer<typeof publishResultSchema>;

export const getPublicationCheckQuerySchema = z.object({
  id: articleIdSchema,
});
export type GetPublicationCheckQuery = z.infer<typeof getPublicationCheckQuerySchema>;

export const frontmatterIssueSchema = z.object({
  /** `null` when the YAML as a whole is unusable. */
  field: z.string().nullable(),
  message: z.string(),
});
export type FrontmatterIssueInput = z.infer<typeof frontmatterIssueSchema>;

export const referenceIssueSchema = z.object({
  code: z.string(),
  target: z.string(),
  message: z.string(),
});
export type ReferenceIssue = z.infer<typeof referenceIssueSchema>;

/** What publishing would do, checked without writing anything (ADR-082, ADR-083). Web only. */
export const publicationCheckResultSchema = z.object({
  action: z.enum(["publish", "update", "page"]),
  frontmatterIssues: z.array(frontmatterIssueSchema),
  referenceIssues: z.array(referenceIssueSchema),
  /** Referenced keys only the draft bucket holds; publishing copies them to the public bucket first (ADR-083). */
  assetsToCopy: z.array(z.string()),
  /** Referenced keys found in neither bucket; publishing is refused while any remain (ADR-083). */
  missingAssets: z.array(z.string()),
});
export type PublicationCheckResult = z.infer<typeof publicationCheckResultSchema>;

export const getDeployStatusQuerySchema = z.object({
  commitSha: z.string().min(1).max(128),
});
export type GetDeployStatusQuery = z.infer<typeof getDeployStatusQuerySchema>;

export const deployStatusSchema = z.enum(["pending", "success", "failure", "unknown"]);
export type DeployStatus = z.infer<typeof deployStatusSchema>;

/** The deploy state of one pushed commit, read live from GitHub Actions (ADR-083). Web only. */
export const deployStatusResultSchema = z.object({
  status: deployStatusSchema,
  /** The first failed run's page; set only when the status is `failure` and the run has one. */
  runUrl: z.string().nullable(),
});
export type DeployStatusResult = z.infer<typeof deployStatusResultSchema>;

export const unpublishArticleInputSchema = z.object({
  id: articleIdSchema,
  revision: z.string().min(1, "Revision is required."),
});
export type UnpublishArticleInput = z.infer<typeof unpublishArticleInputSchema>;

export const unpublishResultSchema = z.object({
  id: articleIdSchema,
  status: z.literal("unpublished"),
  commitSha: z.string(),
});
export type UnpublishResult = z.infer<typeof unpublishResultSchema>;

export const deleteArticleInputSchema = z.object({
  id: articleIdSchema,
  revision: z.string().min(1, "Revision is required."),
});
export type DeleteArticleInput = z.infer<typeof deleteArticleInputSchema>;

export const deleteArticleResultSchema = z.object({
  id: articleIdSchema,
  commitSha: z.string(),
});
export type DeleteArticleResult = z.infer<typeof deleteArticleResultSchema>;

export const discardDraftInputSchema = z.object({
  id: articleIdSchema,
  revision: z.string().min(1, "Revision is required."),
});
export type DiscardDraftInput = z.infer<typeof discardDraftInputSchema>;

export const discardDraftResultSchema = z.object({
  id: articleIdSchema,
  /** The lifecycle that was closed into its history ref (ADR-055). */
  lifecycleId: z.string(),
  /** What the article is after the discard: its main version, or `null` for a draft that never reached main. */
  article: articleDocumentSchema.nullable(),
});
export type DiscardDraftResult = z.infer<typeof discardDraftResultSchema>;

const commitOidSchema = z.string().regex(/^[0-9a-f]{40}$/, "Use a full commit OID.");

export const getHistoryQuerySchema = z.object({
  id: articleIdSchema,
});
export type GetHistoryQuery = z.infer<typeof getHistoryQuerySchema>;

export const lifecycleSummarySchema = z.object({
  /** `null` only for an editing draft whose head the CMS did not write; it then has one version. */
  lifecycleId: z.string().nullable(),
  state: z.enum(["editing", "discarded"]),
  /** Read from the lifecycle ID; `null` when there is none. */
  startedAt: z.string().nullable(),
});
export type LifecycleSummary = z.infer<typeof lifecycleSummarySchema>;

export const listVersionsQuerySchema = z.object({
  id: articleIdSchema,
  /** Omitted for the editing draft's lifecycle. */
  lifecycle: z.string().optional(),
});
export type ListVersionsQuery = z.infer<typeof listVersionsQuerySchema>;

export const versionSummarySchema = z.object({
  commit: z.string(),
  committedDate: z.string(),
  actor: actorTypeSchema,
  /** The version a restore copied, from the `CMS-Restored-From` trailer. */
  restoredFrom: z.string().nullable(),
});
export type VersionSummary = z.infer<typeof versionSummarySchema>;

export const getVersionQuerySchema = z.object({
  id: articleIdSchema,
  commit: commitOidSchema,
});
export type GetVersionQuery = z.infer<typeof getVersionQuerySchema>;

export const articleVersionSchema = versionSummarySchema.extend({
  id: articleIdSchema,
  frontmatterRaw: z.string(),
  body: z.string(),
});
export type ArticleVersion = z.infer<typeof articleVersionSchema>;

export const uploadAssetQuerySchema = z.object({
  articleId: articleIdSchema,
});
export type UploadAssetQuery = z.infer<typeof uploadAssetQuerySchema>;

/**
 * Only the key's presence is checked here; its format is the store's to
 * reject, because the accepted shape is the one uploads create (ADR-069).
 */
export const getAssetQuerySchema = z.object({
  key: z.string(),
});
export type GetAssetQuery = z.infer<typeof getAssetQuerySchema>;

export const assetUploadResultSchema = z.object({
  key: z.string().min(1),
});
export type AssetUploadResult = z.infer<typeof assetUploadResultSchema>;

/** Which bucket an indexed asset lives in (ADR-072); only `draft` is written yet. */
export const assetScopeSchema = z.enum(["draft", "public"]);
export type AssetScope = z.infer<typeof assetScopeSchema>;

export const indexedAssetSchema = z.object({
  key: z.string().min(1),
  scope: assetScopeSchema,
  size: z.number().int().nonnegative(),
  contentType: z.string().min(1),
  uploadedAt: z.number().int().nonnegative(),
});
export type IndexedAsset = z.infer<typeof indexedAssetSchema>;

export const listAssetsQuerySchema = z.object({
  q: z.string().max(200).optional(),
  scope: assetScopeSchema.optional(),
});
export type ListAssetsQuery = z.infer<typeof listAssetsQuerySchema>;

export const deleteAssetQuerySchema = z.object({
  key: z.string().min(1),
});
export type DeleteAssetQuery = z.infer<typeof deleteAssetQuerySchema>;

export const deleteAssetResultSchema = z.object({
  deleted: z.literal(true),
  key: z.string().min(1),
});
export type DeleteAssetResult = z.infer<typeof deleteAssetResultSchema>;

export const rebuildAssetIndexResultSchema = z.object({
  scope: z.literal("draft"),
  count: z.number().int().nonnegative(),
  pages: z.number().int().nonnegative(),
});
export type RebuildAssetIndexResult = z.infer<typeof rebuildAssetIndexResultSchema>;

export const restoreVersionInputSchema = z.object({
  id: articleIdSchema,
  /** What the user compared the version with; `null` when no article has this ID (ADR-061). */
  revision: z.string().min(1, "Revision is required.").nullable(),
  commit: commitOidSchema,
});
export type RestoreVersionInput = z.infer<typeof restoreVersionInputSchema>;

export const linkTitleQuerySchema = z.object({
  url: z.string().min(1).max(2048),
});
export type LinkTitleQuery = z.infer<typeof linkTitleQuerySchema>;

export function createHealthResponse(): HealthData {
  return {
    status: "ok",
    apiVersion: CMS_API_VERSION,
  };
}

export { getArticleTypeFromId, MANAGED_FIXED_PAGES, validateArticleId };
