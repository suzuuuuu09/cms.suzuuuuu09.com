import {
  type ArticleType,
  CAREER_PAGE_ID,
  checkCareer,
  checkDraftFrontmatter,
  CmsApiHttpError,
  type DeployStatusResult,
  editFrontmatterField,
  type FrontmatterIssue,
  MANAGED_FIXED_PAGES,
  readFrontmatter,
} from "@cms/api-contract/schemas";
import {
  type ContentReferenceEntry,
  type ContentReferenceIssue,
  computePublicationTransition,
  formatPublicationTimestamp,
  getCollectionFrontmatterIssues,
  hasDuplicateSlug,
  inspectContentReferences,
  type PublicationEntry,
} from "@suzuuuuu09/portfolio-core/publication";
import {
  blogPublicationFrontmatterSchema,
  fixedPageFrontmatterSchema,
  productPublicationFrontmatterSchema,
} from "@suzuuuuu09/portfolio-core/schema";
import type { WorkflowRunInfo } from "./github/gateway";

export type PublicationCheckAction = "publish" | "update" | "page";

export interface MainArticleText {
  id: string;
  type: ArticleType;
  frontmatterRaw: string;
  body: string;
}

export interface PublicationPreparation {
  action: PublicationCheckAction;
  frontmatterRaw: string;
  timestamp: string;
  keptPublishDate?: string;
  frontmatterIssues: FrontmatterIssue[];
  referenceIssues: ContentReferenceIssue[];
}

const MANAGED_FIELDS = ["isPublish", "publishDate", "updateDate", "publishedOnce"] as const;

const COLLECTION_ISSUE_FIELDS: Record<string, string> = {
  "frontmatter.title.missing": "title",
  "frontmatter.slug.missing": "slug",
  "frontmatter.tags.invalid": "tags",
  "frontmatter.description.invalid": "description",
  "frontmatter.is-publish.invalid": "isPublish",
  "blog.category.invalid": "category",
  "blog.publish-date.invalid": "publishDate",
  "blog.update-date.invalid": "updateDate",
  "blog.career.invalid": "careerDate",
  "product.media-source.invalid": "thumbnail",
  "product.carousel.invalid": "carousel",
  "product.publish-date.invalid": "publishDate",
  "product.update-date.invalid": "updateDate",
};

const DATE_FIELDS = new Set(["publishDate", "updateDate", "careerDate"]);

const INVALID_DATE_MESSAGE =
  "日付は「2027-01-01」か「2027-01-01T09:00+09:00」のように書いてください。月・日・時・分は2桁です。";

function isFixedPage(id: string): boolean {
  return (MANAGED_FIXED_PAGES as readonly string[]).includes(id);
}

function fieldsOf(frontmatterRaw: string): Record<string, unknown> | null {
  const read = readFrontmatter(frontmatterRaw);
  return read.ok ? read.fields : null;
}

function isPublishedOnMain(mainFrontmatterRaw: string | undefined): boolean {
  if (mainFrontmatterRaw === undefined) {
    return false;
  }
  const fields = fieldsOf(mainFrontmatterRaw);
  return fields?.isPublish === true;
}

function applyTransition(
  frontmatterRaw: string,
  action: "publish" | "update" | "unpublish",
  now: Date,
  resetPublishDate = false,
): { frontmatterRaw: string; timestamp: string } {
  const fields = fieldsOf(frontmatterRaw);
  if (fields === null) {
    return { frontmatterRaw, timestamp: formatPublicationTimestamp(now) };
  }

  const input = { ...fields };
  if (action === "update") {
    input.isPublish = true;
  }
  if (action === "publish" && resetPublishDate) {
    input.publishDate = null;
    if (fields.updateDate !== undefined) {
      input.updateDate = null;
    }
  }

  const result = computePublicationTransition(action, input, { now });
  if (!result.ok) {
    return { frontmatterRaw, timestamp: formatPublicationTimestamp(now) };
  }

  let next = frontmatterRaw;
  for (const field of MANAGED_FIELDS) {
    if (result.frontmatter[field] !== fields[field]) {
      next = editFrontmatterField(next, field, result.frontmatter[field] ?? null);
    }
  }
  return { frontmatterRaw: next, timestamp: result.timestamp };
}

export function prepareUnpublish(mainFrontmatterRaw: string, now: Date): string {
  return applyTransition(mainFrontmatterRaw, "unpublish", now).frontmatterRaw;
}

function publicationSchemaFor(type: ArticleType) {
  if (type === "blog") {
    return blogPublicationFrontmatterSchema;
  }
  if (type === "product") {
    return productPublicationFrontmatterSchema;
  }
  return fixedPageFrontmatterSchema;
}

function dedupeIssues(issues: FrontmatterIssue[]): FrontmatterIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = `${issue.field ?? ""}\n${issue.message}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function mainSlugEntries(mainArticles: readonly MainArticleText[]): PublicationEntry[] {
  return mainArticles.map((article) => ({
    collection: article.type,
    filePath: article.id,
    slug: fieldsOf(article.frontmatterRaw)?.slug,
  }));
}

export function mainReferenceEntries(
  mainArticles: readonly MainArticleText[],
): ContentReferenceEntry[] {
  return mainArticles.map((article) => {
    const fields = fieldsOf(article.frontmatterRaw) ?? {};
    const fileName = article.id.split("/").at(-1) ?? article.id;
    return {
      collection: article.type,
      filePath: article.id,
      basename: fileName,
      slug: typeof fields.slug === "string" ? fields.slug : fileName.replace(/\.md$/, ""),
      title: typeof fields.title === "string" ? fields.title : "",
      isPublish: article.type === "page" ? true : fields.isPublish === true,
    };
  });
}

export function validatePublicationFrontmatter(input: {
  id: string;
  type: ArticleType;
  frontmatterRaw: string;
  mainFrontmatterRaw?: string;
  mainArticles: readonly MainArticleText[];
}): FrontmatterIssue[] {
  const { id, type, frontmatterRaw, mainFrontmatterRaw, mainArticles } = input;
  const publishedOnMain =
    mainFrontmatterRaw !== undefined &&
    (fieldsOf(mainFrontmatterRaw)?.isPublish === true ||
      fieldsOf(mainFrontmatterRaw)?.publishedOnce === true);
  const issues = checkDraftFrontmatter(type, frontmatterRaw, mainFrontmatterRaw, publishedOnMain);

  const fields = fieldsOf(frontmatterRaw);
  if (fields === null) {
    return dedupeIssues(issues);
  }

  const parsed = publicationSchemaFor(type).safeParse(fields);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path.map(String).join(".");
      const isInvalidDate = DATE_FIELDS.has(field) && issue.code !== "custom";
      issues.push({
        field: field === "" ? null : field,
        message: isInvalidDate ? INVALID_DATE_MESSAGE : issue.message,
      });
    }
  }

  if (id === CAREER_PAGE_ID) {
    issues.push(...checkCareer(fields.career));
  }

  if (type === "blog" || type === "product") {
    for (const issue of getCollectionFrontmatterIssues(type, fields)) {
      issues.push({
        field: COLLECTION_ISSUE_FIELDS[issue.code] ?? null,
        message: issue.code.endsWith("-date.invalid") ? INVALID_DATE_MESSAGE : issue.message,
      });
    }

    if (
      hasDuplicateSlug({
        collection: type,
        filePath: id,
        slug: fields.slug,
        entries: mainSlugEntries(mainArticles),
      })
    ) {
      issues.push({
        field: "slug",
        message: `slug '${String(fields.slug)}' is already used by another ${type} article on main.`,
      });
    }
  }

  return dedupeIssues(issues);
}

function keptPublishDateOf(frontmatterRaw: string): string | undefined {
  const publishDate = fieldsOf(frontmatterRaw)?.publishDate ?? "";
  return String(publishDate).trim() || undefined;
}

export function preparePublication(input: {
  id: string;
  type: ArticleType;
  frontmatterRaw: string;
  body: string;
  mainFrontmatterRaw?: string;
  mainArticles: readonly MainArticleText[];
  now: Date;
  resetPublishDate?: boolean;
}): PublicationPreparation {
  const { id, type, frontmatterRaw, body, mainFrontmatterRaw, mainArticles, now } = input;
  const action: PublicationCheckAction = isFixedPage(id)
    ? "page"
    : isPublishedOnMain(mainFrontmatterRaw)
      ? "update"
      : "publish";

  const transitioned =
    action === "page"
      ? { frontmatterRaw, timestamp: formatPublicationTimestamp(now) }
      : applyTransition(frontmatterRaw, action, now, input.resetPublishDate);

  const keptPublishDate =
    action === "publish" && !input.resetPublishDate ? keptPublishDateOf(frontmatterRaw) : undefined;

  return {
    action,
    frontmatterRaw: transitioned.frontmatterRaw,
    timestamp: transitioned.timestamp,
    ...(keptPublishDate === undefined ? {} : { keptPublishDate }),
    frontmatterIssues: validatePublicationFrontmatter({
      id,
      type,
      frontmatterRaw: transitioned.frontmatterRaw,
      mainFrontmatterRaw,
      mainArticles,
    }),
    referenceIssues: inspectContentReferences({
      collection: type,
      filePath: id,
      body,
      entries: mainReferenceEntries(mainArticles),
    }),
  };
}

export function assertPublishable(preparation: PublicationPreparation): void {
  if (preparation.frontmatterIssues.length > 0) {
    throw new CmsApiHttpError(422, "INVALID_FRONTMATTER", "Frontmatter cannot be published.", {
      hint: "Fix the listed fields and publish again.",
      details: { issues: preparation.frontmatterIssues },
    });
  }
}

const NON_FAILURE_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

export function deployStatusFromRuns(runs: readonly WorkflowRunInfo[] | null): DeployStatusResult {
  if (runs === null) {
    return { status: "unknown", runUrl: null };
  }
  if (runs.length === 0 || runs.some((run) => run.status !== "completed")) {
    return { status: "pending", runUrl: null };
  }
  const failed = runs.find((run) => !NON_FAILURE_CONCLUSIONS.has(run.conclusion ?? ""));
  if (failed) {
    return { status: "failure", runUrl: failed.htmlUrl !== "" ? failed.htmlUrl : null };
  }
  return { status: "success", runUrl: null };
}

export function notPublished(id: string): CmsApiHttpError {
  return new CmsApiHttpError(409, "NOT_PUBLISHED", `Article '${id}' is not published on main.`, {
    hint: "Only a published article can be unpublished.",
  });
}

export function notOnMain(id: string): CmsApiHttpError {
  return new CmsApiHttpError(409, "NOT_ON_MAIN", `Article '${id}' does not exist on main.`, {
    hint: "A draft-only article is removed by discarding its draft.",
  });
}
