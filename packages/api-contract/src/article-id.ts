import { z } from "zod";

export const MANAGED_FIXED_PAGES = ["about.md", "profile.md", "privacy-policy.md"] as const;
export type ManagedFixedPageId = (typeof MANAGED_FIXED_PAGES)[number];

export const ARTICLE_TYPES = ["blog", "product", "page"] as const;
export type ArticleType = (typeof ARTICLE_TYPES)[number];

const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;
const FIXED_PAGE_SET = new Set<string>(MANAGED_FIXED_PAGES);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export type ArticleIdValidationResult =
  | { ok: true; id: string; type: ArticleType }
  | { ok: false; reason: string };

/**
 * Validates a canonical repository-relative article ID (`blog/<file>.md`,
 * `product/<file>.md`, or one of the managed root fixed pages).
 *
 * Rejects path traversal, leading/trailing slashes, backslashes, nested
 * subdirectories, control characters, and encoded path separators while
 * preserving legacy non-ASCII filenames already present in portfolio-content.
 */
export function validateArticleId(rawId: string): ArticleIdValidationResult {
  if (rawId.length === 0) {
    return { ok: false, reason: "Article ID must not be empty." };
  }
  if (rawId !== rawId.trim()) {
    return { ok: false, reason: "Article ID must not have leading or trailing whitespace." };
  }
  if (hasControlChar(rawId)) {
    return { ok: false, reason: "Article ID contains invalid control characters." };
  }
  if (rawId.includes("\\")) {
    return { ok: false, reason: "Article ID must not contain backslashes." };
  }
  if (rawId.startsWith("/") || rawId.endsWith("/")) {
    return {
      ok: false,
      reason: "Article ID must be repository-relative without leading/trailing slashes.",
    };
  }
  if (ENCODED_TRAVERSAL_RE.test(rawId)) {
    return {
      ok: false,
      reason: "Article ID must not contain percent-encoded path segments or separators.",
    };
  }

  if (FIXED_PAGE_SET.has(rawId)) {
    return { ok: true, id: rawId, type: "page" };
  }

  const parts = rawId.split("/");
  if (parts.length !== 2) {
    return {
      ok: false,
      reason: "Article ID must be blog/<file>.md, product/<file>.md, or a managed fixed page.",
    };
  }

  const [collection, filename] = parts;
  if ((collection !== "blog" && collection !== "product") || !filename) {
    return {
      ok: false,
      reason: "Collection must be 'blog' or 'product'.",
    };
  }
  if (filename === "." || filename === ".." || filename.includes("..")) {
    return { ok: false, reason: "Article ID must not contain parent/current directory segments." };
  }
  if (!filename.endsWith(".md") || filename === ".md") {
    return { ok: false, reason: "Article file must have a non-empty stem ending in .md." };
  }
  if (filename !== filename.trim()) {
    return { ok: false, reason: "Article filename must not have leading or trailing whitespace." };
  }

  return { ok: true, id: rawId, type: collection };
}

export function getArticleTypeFromId(id: string): ArticleType | null {
  const result = validateArticleId(id);
  return result.ok ? result.type : null;
}

export const articleIdSchema = z.string().superRefine((value, ctx) => {
  const result = validateArticleId(value);
  if (!result.ok) {
    ctx.addIssue({
      code: "custom",
      message: result.reason,
    });
  }
});

/**
 * URL-safe slug enforced when creating new blog/product entries (ADR-047).
 * Existing legacy entries keep their existing filenames without migration.
 */
export const slugSchema = z
  .string()
  .min(1, "Slug is required.")
  .max(120, "Slug must be 120 characters or fewer.")
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    "Slug must use lowercase ASCII letters, digits, and single hyphens.",
  );
