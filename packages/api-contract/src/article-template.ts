import { editFrontmatterField } from "./frontmatter";
import type { CreatableArticleType } from "./schemas";

export interface ArticleTemplate {
  /** YAML between the `---` fences, as the file stores it. */
  frontmatterRaw: string;
  body: string;
}

// Copied byte for byte from portfolio-content/templates (unchanged since 2026-11-11)
// instead of read from GitHub, because templates/ is outside the CMS-managed tree (ADR-052).
const ARTICLE_TEMPLATES: Record<CreatableArticleType, ArticleTemplate> = {
  blog: {
    frontmatterRaw: [
      "title:",
      "slug:",
      "author: suzu",
      "emoji: \u{1F5D2}\uFE0F",
      "description:",
      "category:",
      "tags:",
      "isPublish: false",
      "publishDate:",
      "updateDate:",
      "",
    ].join("\n"),
    body: "## 概要\n",
  },
  product: {
    frontmatterRaw: [
      "title:",
      "author: suzu",
      "slug:",
      "tags:",
      "thumbnail:",
      "carousel:",
      "description:",
      "isPublish: false",
      "publishDate:",
      "updateDate:",
      "",
    ].join("\n"),
    body: "",
  },
};

export interface NewArticleFields {
  type: CreatableArticleType;
  slug: string;
  title?: string;
  tags?: string[];
  description?: string;
  category?: string;
  emoji?: string;
  body?: string;
}

/** Applies the collection's article template; only the given fields override its blanks. */
export function buildNewArticle(fields: NewArticleFields): ArticleTemplate {
  const template = ARTICLE_TEMPLATES[fields.type];
  const title = fields.title?.trim() || null;
  const tags = fields.tags && fields.tags.length > 0 ? [...fields.tags] : null;

  let frontmatterRaw = editFrontmatterField(template.frontmatterRaw, "slug", fields.slug);
  frontmatterRaw = editFrontmatterField(frontmatterRaw, "title", title);
  frontmatterRaw = editFrontmatterField(frontmatterRaw, "tags", tags);
  for (const key of ["description", "category", "emoji"] as const) {
    if (fields[key]) {
      frontmatterRaw = editFrontmatterField(frontmatterRaw, key, fields[key]);
    }
  }

  return { frontmatterRaw, body: fields.body ?? template.body };
}

export interface ExistingArticleRef {
  id: string;
  type: string;
  slug: string;
}

export type CreateConflict = "slug-in-use" | "file-exists";

// Same normalization as hasDuplicateSlug in suzuuuuu09.com/src/lib/publication-rules.cjs,
// so the CMS never accepts a slug that the site's publish check would reject as a duplicate.
// Not imported from portfolio-core because the CMS does not depend on it yet.
function normalizeSlugForComparison(slug: string): string {
  const trimmed = slug.trim().replace(/^\/+/, "");
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    // A malformed escape cannot equal a valid new slug after decoding, so compare it as is.
  }
  return decoded.toLowerCase();
}

/**
 * Existing file names are independent of slugs, so a free slug can still collide
 * with an existing `<slug>.md`. File names compare case-insensitively because
 * macOS checkouts treat `Foo.md` and `foo.md` as the same file.
 */
export function findCreateConflict(
  existing: Iterable<ExistingArticleRef>,
  type: CreatableArticleType,
  slug: string,
): CreateConflict | null {
  const newId = `${type}/${slug}.md`.toLowerCase();
  const newSlug = normalizeSlugForComparison(slug);
  let fileExists = false;

  for (const article of existing) {
    if (article.type !== type) {
      continue;
    }
    if (normalizeSlugForComparison(article.slug) === newSlug) {
      return "slug-in-use";
    }

    if (article.id.toLowerCase() === newId) {
      fileExists = true;
    }
  }

  return fileExists ? "file-exists" : null;
}
