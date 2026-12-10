// Publication transitions and checks shared by the GitHub and mock stores
// (ADR-082). The date rules are portfolio-core's; this module only decides
// which action main implies, writes the managed fields back into the raw
// YAML, and collects the publish-time violations.
import {
  type ArticleType,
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

/** One article as it stands on main, for slug and reference checks. */
export interface MainArticleText {
  id: string;
  type: ArticleType;
  frontmatterRaw: string;
  body: string;
}

export interface PublicationPreparation {
  action: PublicationCheckAction;
  /** Frontmatter after the transition; unchanged for a fixed page. */
  frontmatterRaw: string;
  /** The transition timestamp (JST), or the check instant for a fixed page. */
  timestamp: string;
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

/**
 * Applies a portfolio-core transition and writes back only the managed
 * fields whose value it actually changed, so an update touches the
 * `updateDate` line and never reformats `publishDate` (ADR-082).
 */
function applyTransition(
  frontmatterRaw: string,
  action: "publish" | "update" | "unpublish",
  now: Date,
): { frontmatterRaw: string; timestamp: string } {
  const fields = fieldsOf(frontmatterRaw);
  if (fields === null) {
    // The publish check reports the YAML error; there is nothing to edit (ADR-053).
    return { frontmatterRaw, timestamp: formatPublicationTimestamp(now) };
  }

  // "update" requires a published input, but the action came from main: a
  // draft that predates main's publication (or had isPublish edited off)
  // still counts as an update of the published article.
  const input =
    action === "update" && fields.isPublish !== true ? { ...fields, isPublish: true } : fields;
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

/** The transition applied to main's own frontmatter when unpublishing. */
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

/** Reference entries are built from main only: a draft target is never resolved against other drafts. */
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
      // A fixed page on main is live even though it carries no isPublish flag.
      isPublish: article.type === "page" ? true : fields.isPublish === true,
    };
  });
}

/**
 * Every publish-time violation of the transitioned frontmatter: the draft
 * check, portfolio-core's published schema, the collection rules (the
 * career pair included), and a slug duplicate on main (ADR-082).
 */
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
      issues.push({ field: field === "" ? null : field, message: issue.message });
    }
  }

  if (type === "blog" || type === "product") {
    for (const issue of getCollectionFrontmatterIssues(type, fields)) {
      issues.push({
        field: COLLECTION_ISSUE_FIELDS[issue.code] ?? null,
        message: issue.message,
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

/**
 * The publish decision for one article: which transition main implies, the
 * frontmatter it produces, and every check publishing runs (ADR-082).
 * Reference problems are warnings and never join `frontmatterIssues`.
 */
export function preparePublication(input: {
  id: string;
  type: ArticleType;
  /** The version being published: the draft when there is one, else main. */
  frontmatterRaw: string;
  body: string;
  mainFrontmatterRaw?: string;
  mainArticles: readonly MainArticleText[];
  now: Date;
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
      : applyTransition(frontmatterRaw, action, now);

  return {
    action,
    frontmatterRaw: transitioned.frontmatterRaw,
    timestamp: transitioned.timestamp,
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

/** Refuses a publish whose check came back with violations (ADR-040, ADR-082). */
export function assertPublishable(preparation: PublicationPreparation): void {
  if (preparation.frontmatterIssues.length > 0) {
    throw new CmsApiHttpError(422, "INVALID_FRONTMATTER", "Frontmatter cannot be published.", {
      hint: "Fix the listed fields and publish again.",
      details: { issues: preparation.frontmatterIssues },
    });
  }
}

const NON_FAILURE_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

/**
 * Folds one commit's workflow runs into the deploy status the publish dialog
 * shows (ADR-083): no runs or any run still going is `pending`, a completed
 * run that did not succeed is `failure` (first such run's URL), unreadable
 * runs are `unknown`.
 */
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
