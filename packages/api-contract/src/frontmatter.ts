import { isMap, isScalar, parseDocument } from "yaml";
import { slugSchema } from "./article-id";
import type { ArticleType } from "./article-id";

// Blank `key:` and unwrapped long values are how the existing articles and
// templates are written; with these options all 31 of them re-serialize byte
// for byte, so an edit touches only the edited line (ADR-053).
const KEEP_EXISTING_STYLE = { nullStr: "", lineWidth: 0 } as const;

export const BLOG_CATEGORIES = ["tech", "idea", "private", "work"] as const;

export function isBlogCategory(value: unknown): boolean {
  return (BLOG_CATEGORIES as readonly unknown[]).includes(value);
}

export type FrontmatterFields = Record<string, unknown>;

export type FrontmatterReadResult =
  | { ok: true; fields: FrontmatterFields }
  | { ok: false; line: number | null; message: string };

export interface FrontmatterIssue {
  /** `null` when the YAML as a whole is unusable. */
  field: string | null;
  message: string;
}

/**
 * Frontmatter that cannot be edited field by field. Carries the same line and
 * message `readFrontmatter` reports, so callers can surface it unchanged.
 */
export class InvalidFrontmatterError extends Error {
  readonly line: number | null;

  constructor(message: string, line: number | null) {
    super(message);
    this.name = "InvalidFrontmatterError";
    this.line = line;
  }
}

export function readFrontmatter(raw: string): FrontmatterReadResult {
  const doc = parseDocument(raw);

  const error = doc.errors[0];
  if (error) {
    return { ok: false, line: error.linePos?.[0].line ?? null, message: error.message };
  }

  if (doc.contents === null) {
    return { ok: true, fields: {} };
  }
  if (!isMap(doc.contents)) {
    return { ok: false, line: null, message: "Frontmatter must be key: value pairs." };
  }

  return { ok: true, fields: doc.toJS() as FrontmatterFields };
}

// Re-serializing a document with syntax errors keeps only the part that
// parsed, silently dropping the rest, so such YAML must be refused before any
// edit rather than rewritten (issue #106). Validity is judged exactly as
// `readFrontmatter` judges it.
function parseEditableDocument(raw: string) {
  const doc = parseDocument(raw);

  const error = doc.errors[0];
  if (error) {
    throw new InvalidFrontmatterError(error.message, error.linePos?.[0].line ?? null);
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new InvalidFrontmatterError("Frontmatter must be key: value pairs.", null);
  }

  return doc;
}

/** Sets one field in place; `null` leaves a blank `key:` instead of removing it. */
export function editFrontmatterField(raw: string, key: string, value: unknown): string {
  const doc = parseEditableDocument(raw);
  doc.set(key, value);
  return doc.toString(KEEP_EXISTING_STYLE);
}

/**
 * Frontmatter for a copy under a new slug: the fields publishing sets go back
 * to the template's unpublished state, everything else stays (ADR-063).
 */
export function duplicateFrontmatter(
  raw: string,
  { slug, title }: { slug: string; title?: string },
): string {
  const doc = parseEditableDocument(raw);

  doc.set("slug", slug);
  if (title !== undefined) {
    doc.set("title", title.trim() || null);
  }

  doc.set("isPublish", false);
  doc.set("publishDate", null);
  doc.set("updateDate", null);
  // Not in the templates; a kept publishedOnce would lock the copy's slug.
  doc.delete("publishedOnce");
  doc.delete("modifiedDate");

  return doc.toString(KEEP_EXISTING_STYLE);
}

const PUBLICATION_FIELDS = [
  "isPublish",
  "publishDate",
  "updateDate",
  "publishedOnce",
  "modifiedDate",
  "slug",
] as const;

/**
 * What restoring a version onto an article that has been published saves
 * (ADR-114). A version from before the first publication lacks what keeps the
 * public URL fixed, so its publication fields become the current ones, present
 * or not; everything else stays. A fixed page has no such fields.
 *
 * YAML that cannot be read is returned as it is: the save check refuses it.
 */
export function frontmatterForPublishedArticle(
  type: ArticleType,
  versionRaw: string,
  currentRaw: string,
): string {
  const version = readFrontmatter(versionRaw);
  const current = readFrontmatter(currentRaw);
  if (type === "page" || !version.ok || !current.ok || version.fields.publishedOnce === true) {
    return versionRaw;
  }

  const doc = parseEditableDocument(versionRaw);
  const currentDoc = parseEditableDocument(currentRaw);
  for (const key of PUBLICATION_FIELDS) {
    if (currentDoc.has(key)) {
      // The node, not the value, so a quoted date stays quoted.
      const node = currentDoc.get(key, true);
      doc.set(key, isScalar(node) ? node : current.fields[key]);
    } else if (doc.has(key)) {
      doc.delete(key);
    }
  }
  return doc.toString(KEEP_EXISTING_STYLE);
}

function isFilled(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  return value !== null && value !== undefined && value !== "";
}

/**
 * Rejects only contradictions a draft can never resolve by being filled in
 * further. Missing or half-filled fields (such as one half of the career pair)
 * are left to the publish check, so saving mid-edit never fails (ADR-053).
 *
 * `isPublishedOnMain` also locks the slug of published articles that have no
 * `publishedOnce` (ADR-065).
 */
export function checkDraftFrontmatter(
  type: ArticleType,
  raw: string,
  previousRaw?: string,
  isPublishedOnMain = false,
): FrontmatterIssue[] {
  const read = readFrontmatter(raw);
  if (!read.ok) {
    const where = read.line === null ? "" : ` (line ${read.line})`;
    return [{ field: null, message: `${read.message}${where}` }];
  }

  const fields = read.fields;
  const issues: FrontmatterIssue[] = [];

  if (type === "blog" && isFilled(fields.category)) {
    if (!isBlogCategory(fields.category)) {
      issues.push({
        field: "category",
        message: `category must be one of ${BLOG_CATEGORIES.join(", ")}.`,
      });
    }
  }

  if (type === "product" && isFilled(fields.thumbnail) && isFilled(fields.carousel)) {
    issues.push({ field: "thumbnail", message: "Set either thumbnail or carousel, not both." });
  }

  const previous = previousRaw === undefined ? undefined : readFrontmatter(previousRaw);
  const previousFields = previous?.ok ? previous.fields : {};
  const slugChanged = previous !== undefined && fields.slug !== previousFields.slug;
  const wasPublished = previousFields.publishedOnce === true;

  // The slug lock reads publishedOnce from the previous save, so letting a
  // save drop it would unlock the slug for the save after (ADR-053).
  if (wasPublished && fields.publishedOnce !== true) {
    issues.push({
      field: "publishedOnce",
      message: "publishedOnce of a published article cannot be removed.",
    });
  }

  // Existing slugs predate the ADR-052 rule, so only a changed slug is judged.
  if (slugChanged && (wasPublished || isPublishedOnMain)) {
    issues.push({ field: "slug", message: "The slug of a published article cannot change." });
  } else if (slugChanged && isFilled(fields.slug)) {
    const slug = slugSchema.safeParse(fields.slug);
    if (!slug.success) {
      issues.push({ field: "slug", message: slug.error.issues[0]?.message ?? "Invalid slug." });
    }
  }

  return issues;
}
