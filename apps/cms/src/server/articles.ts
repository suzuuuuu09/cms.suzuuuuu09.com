// Article rules shared by every store behind CmsApiHandlers, so the mock and
// GitHub answer the same request the same way.
import {
  type ArticleDocument,
  type ArticleListItem,
  type ArticleStatus,
  type ArticleSummary,
  type ArticleType,
  type ArticleVersion,
  checkDraftFrontmatter,
  CmsApiHttpError,
  compareByRecentUpdate,
  type CreatableArticleType,
  type CreateArticleInput,
  type DuplicateArticleInput,
  duplicateFrontmatter,
  editFrontmatterField,
  findCreateConflict,
  findReferencedPaths,
  frontmatterForPublishedArticle,
  type ListArticlesMeta,
  type ListArticlesQuery,
  publicPathOf,
  readFrontmatter,
  searchArticles,
  type UpdateArticleInput,
} from "@cms/api-contract/schemas";

export function cloneDocument(doc: ArticleDocument): ArticleDocument {
  return { ...doc, tags: [...doc.tags] };
}

// The list shows what the YAML says, so a YAML-only edit is reflected there too.
export function summaryFields(frontmatterRaw: string, fallbackSlug: string) {
  const read = readFrontmatter(frontmatterRaw);
  const fields = read.ok ? read.fields : {};
  return {
    title: typeof fields.title === "string" ? fields.title : "",
    slug: typeof fields.slug === "string" ? fields.slug : fallbackSlug,
    tags: Array.isArray(fields.tags) ? fields.tags.filter((t) => typeof t === "string") : [],
  };
}

/** Publication state lives on main; a draft never changes it until it is published. */
export function statusFromMain(mainFrontmatterRaw: string | undefined): ArticleStatus {
  if (mainFrontmatterRaw === undefined) {
    return "draft";
  }

  const read = readFrontmatter(mainFrontmatterRaw);
  const fields = read.ok ? read.fields : {};
  if (fields.isPublish === true) {
    return "published";
  }
  return fields.publishedOnce === true ? "unpublished" : "draft";
}

export function toSummary(doc: ArticleDocument): ArticleSummary {
  return {
    id: doc.id,
    type: doc.type,
    slug: doc.slug,
    title: doc.title,
    tags: [...doc.tags],
    status: doc.status,
    hasDraft: doc.hasDraft,
    onMain: doc.onMain,
    revision: doc.revision,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
  };
}

/** `docs` holds each article once, as its draft if it has one. */
export function listPage(
  docs: ArticleDocument[],
  query: ListArticlesQuery,
): { items: ArticleListItem[]; meta: ListArticlesMeta } {
  const all = searchArticles(docs, query, compareByRecentUpdate);

  const offset = query.cursor ? Math.max(0, Number.parseInt(query.cursor, 10) || 0) : 0;
  const items = all
    .slice(offset, offset + query.limit)
    .map((doc) => (query.includeBody ? { ...toSummary(doc), body: doc.body } : toSummary(doc)));
  const nextOffset = offset + items.length;

  return {
    items,
    meta: { total: all.length, nextCursor: nextOffset < all.length ? String(nextOffset) : null },
  };
}

export function findBacklinks(docs: ArticleDocument[], target: ArticleDocument): ArticleSummary[] {
  const targetPath = publicPathOf(target);
  if (!targetPath) {
    return [];
  }

  return docs
    .filter((doc) => doc.id !== target.id && findReferencedPaths(doc.body).has(targetPath))
    .sort(compareByRecentUpdate)
    .map(toSummary);
}

export function notFound(id: string): CmsApiHttpError {
  return new CmsApiHttpError(404, "NOT_FOUND", `Article '${id}' was not found.`);
}

export function versionNotFound(id: string): CmsApiHttpError {
  return new CmsApiHttpError(404, "NOT_FOUND", `No such version of '${id}'.`, {
    hint: "Reload the history; the lifecycle or version may be gone.",
  });
}

/**
 * Refuses a restore unless the article is still what the user compared the
 * version with; a `null` revision means no article had this ID (ADR-061).
 */
export function assertRestorable(
  id: string,
  current: ArticleDocument | undefined,
  revision: string | null,
) {
  if (!current && revision !== null) {
    throw notFound(id);
  }
  if (current && current.revision !== revision) {
    throw revisionConflict(id);
  }
}

/** The version as a restore onto `current` saves it, which is also what the diff showed (ADR-114). */
export function versionToRestore(
  version: ArticleVersion,
  current: ArticleDocument | undefined,
): ArticleVersion {
  if (!current || current.status === "draft") {
    return version;
  }
  return {
    ...version,
    frontmatterRaw: frontmatterForPublishedArticle(
      current.type,
      version.frontmatterRaw,
      current.frontmatterRaw,
    ),
  };
}

/** `existing` holds every article on main and in drafts. */
function assertNoCreateConflict(
  existing: Iterable<ArticleDocument>,
  type: CreatableArticleType,
  slug: string,
): string {
  const id = `${type}/${slug}.md`;
  const conflict = findCreateConflict(existing, type, slug);

  if (conflict === "slug-in-use") {
    throw new CmsApiHttpError(
      409,
      "SLUG_ALREADY_USED",
      `Slug '${slug}' is already used in ${type}.`,
      {
        hint: "Choose a different slug.",
      },
    );
  }
  if (conflict === "file-exists") {
    throw new CmsApiHttpError(409, "ARTICLE_ALREADY_EXISTS", `Article '${id}' already exists.`, {
      hint: "Choose a different slug or open the existing article.",
    });
  }

  return id;
}

/** `existing` holds every article on main and in drafts. */
export function assertCreatable(existing: Iterable<ArticleDocument>, input: CreateArticleInput) {
  return assertNoCreateConflict(existing, input.type, input.slug);
}

/**
 * Restoring a removed article creates a new draft under a slug another
 * article may have taken meanwhile, so the create-time check applies (#127).
 * A fixed page's identity is its file name, not a creatable slug.
 */
export function assertRestoreSlugAvailable(
  existing: Iterable<ArticleDocument>,
  type: ArticleType,
  slug: string,
) {
  if (type !== "page") {
    assertNoCreateConflict(existing, type, slug);
  }
}

export interface NewArticle {
  id: string;
  type: CreatableArticleType;
  slug: string;
  frontmatterRaw: string;
  body: string;
}

/** `existing` is as for `assertCreatable`; `source` is the draft, or main without one. */
export function buildDuplicate(
  existing: Iterable<ArticleDocument>,
  source: ArticleDocument | undefined,
  input: DuplicateArticleInput,
): NewArticle {
  if (!source) {
    throw notFound(input.id);
  }
  const { type, frontmatterRaw, body } = source;
  if (type === "page") {
    throw new CmsApiHttpError(400, "INVALID_ARTICLE_ID", "A fixed page cannot be duplicated.", {
      hint: "Use a blog or product article.",
    });
  }
  if (source.revision !== input.revision) {
    throw revisionConflict(input.id);
  }

  const id = assertCreatable(existing, { type, slug: input.slug });
  // Main can hold YAML the CMS never checked, which cannot be edited field by field.
  assertSavableFrontmatter(type, frontmatterRaw);

  return {
    id,
    type,
    slug: input.slug,
    frontmatterRaw: duplicateFrontmatter(frontmatterRaw, input),
    body,
  };
}

/** The document every store answers with right after creating a draft. */
export function newDraftDocument(
  { slug, ...article }: NewArticle,
  metadata: Pick<ArticleDocument, "revision" | "updatedAt" | "updatedBy">,
): ArticleDocument {
  return {
    ...article,
    // Title stays blank rather than filled with the slug, so the missing title stays visible.
    ...summaryFields(article.frontmatterRaw, slug),
    ...metadata,
    status: "draft",
    hasDraft: true,
    onMain: false,
    ref: "draft",
  };
}

export function noDraft(id: string): CmsApiHttpError {
  return new CmsApiHttpError(409, "NO_DRAFT", `Article '${id}' has no draft to discard.`, {
    hint: "Only an article with unpublished edits can be discarded.",
  });
}

export function revisionConflict(id: string): CmsApiHttpError {
  return new CmsApiHttpError(409, "REVISION_CONFLICT", `Revision mismatch for '${id}'.`, {
    hint: "Fetch the latest article revision and merge changes before saving.",
  });
}

/** Refuses frontmatter a draft cannot hold; `previous` is the article it replaces, if any. */
export function assertSavableFrontmatter(
  type: ArticleType,
  raw: string,
  previous?: Pick<ArticleDocument, "frontmatterRaw" | "status">,
) {
  const isPublishedOnMain = previous !== undefined && previous.status !== "draft";
  const issues = checkDraftFrontmatter(type, raw, previous?.frontmatterRaw, isPublishedOnMain);
  if (issues.length > 0) {
    throw new CmsApiHttpError(422, "INVALID_FRONTMATTER", "Frontmatter cannot be saved.", {
      hint: "Fix the listed fields and save again.",
      details: { issues },
    });
  }
}

/**
 * A version restored onto an article main does not hold becomes a new draft,
 * so publication fields a formerly published text carries would make it look
 * published or lock its slug; reset them as duplication does (#127). Callers
 * validate the version first, because the reset re-parses the YAML. A fixed
 * page needs no reset: its file name is its identity, not its frontmatter.
 */
export function frontmatterForRestore(
  type: ArticleType,
  frontmatterRaw: string,
  fallbackSlug: string,
  onMain: boolean,
): string {
  if (onMain || type === "page") {
    return frontmatterRaw;
  }
  return duplicateFrontmatter(frontmatterRaw, {
    slug: summaryFields(frontmatterRaw, fallbackSlug).slug,
  });
}

/** The text an update would save, after the same validation every store applies. */
export function applyUpdate(
  current: ArticleDocument,
  input: UpdateArticleInput,
): { frontmatterRaw: string; body: string } {
  const baseRaw = input.frontmatterRaw ?? current.frontmatterRaw;
  let frontmatterRaw = baseRaw;
  try {
    for (const key of ["title", "slug", "description", "category", "emoji"] as const) {
      if (input[key] !== undefined) {
        frontmatterRaw = editFrontmatterField(frontmatterRaw, key, input[key]);
      }
    }
    if (input.tags !== undefined || input.clearTags) {
      frontmatterRaw = editFrontmatterField(
        frontmatterRaw,
        "tags",
        input.clearTags ? null : input.tags,
      );
    }
  } catch {
    // Broken YAML is refused before it can be re-serialized, and yaml itself
    // throws on a non-map root; checking the text as sent below reports both
    // as 422, not 500, and nothing is saved.
    frontmatterRaw = baseRaw;
  }

  assertSavableFrontmatter(current.type, frontmatterRaw, current);

  return { frontmatterRaw, body: input.body ?? current.body };
}

const FENCE = "---\n";

/**
 * Splits a Markdown file at its `---` fences. A file without a frontmatter block
 * yields an empty `frontmatterRaw` and joins back unchanged. CRLF comes back as LF.
 */
export function splitArticleFile(original: string): { frontmatterRaw: string; body: string } {
  // ADR-050 normalizes CRLF to LF; without it a CRLF file's YAML would be read as body
  // and a metadata edit would add a second frontmatter block.
  const text = original.replace(/\r\n/g, "\n");
  if (!text.startsWith(FENCE)) {
    return { frontmatterRaw: "", body: text };
  }

  const rest = text.slice(FENCE.length);
  let close = 0;
  if (!rest.startsWith(FENCE)) {
    const newlineBeforeFence = rest.indexOf(`\n${FENCE}`);
    // A frontmatter-only file may end at the closing `---` without a newline.
    if (newlineBeforeFence === -1 && rest.endsWith("\n---")) {
      return { frontmatterRaw: rest.slice(0, -"---".length), body: "" };
    }
    if (newlineBeforeFence === -1) {
      return { frontmatterRaw: "", body: text };
    }
    close = newlineBeforeFence + 1;
  }

  return { frontmatterRaw: rest.slice(0, close), body: rest.slice(close + FENCE.length) };
}

// ponytail: an empty `---\n---\n` block joins back without fences; no article uses one.
export function joinArticleFile(frontmatterRaw: string, body: string): string {
  if (frontmatterRaw === "") {
    // Without the empty block, a body that opens with its own `---` block would be
    // read back as frontmatter and could set the fields publishing owns (ADR-064).
    const readBack = splitArticleFile(body);
    return readBack.body === body.replace(/\r\n/g, "\n") ? body : `${FENCE}${FENCE}${body}`;
  }

  const raw = frontmatterRaw.endsWith("\n") ? frontmatterRaw : `${frontmatterRaw}\n`;
  return `${FENCE}${raw}${FENCE}${body}`;
}
