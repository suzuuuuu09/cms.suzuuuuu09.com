import type { ArticleSummary } from "./schemas";

export const PUBLIC_SITE_ORIGIN = "https://suzuuuuu09.com";

// profile.md has no page of its own; the site shows it on the top page.
const FIXED_PAGE_PATHS: Readonly<Record<string, string>> = {
  "about.md": "/about",
  "privacy-policy.md": "/privacy-policy",
};

/** The path the public site serves the article at, or null if it has none. */
export function publicPathOf(article: Pick<ArticleSummary, "id" | "type" | "slug">): string | null {
  if (article.type === "page") {
    return FIXED_PAGE_PATHS[article.id] ?? null;
  }
  return `/${article.type}/${normalizeSlug(article.slug)}`;
}

// Same normalization the site's duplicate-slug check uses, so `/blog/My%2DPost`
// and `/blog/my-post` count as the same article.
function normalizeSlug(slug: string): string {
  const trimmed = slug.trim().replace(/^\/+/, "");
  try {
    return decodeURIComponent(trimmed).toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

const FIXED_PAGE_PATTERN = Object.values(FIXED_PAGE_PATHS)
  .map((path) => path.slice(1))
  .join("|");

/*
 * Articles point at each other with the full URL on its own line (shown as a
 * link card), a Markdown link to the full URL or the bare path, or a WikiLink
 * to the path. A bare path only counts after `(`, `[[`, `|`, `<`, a quote or
 * whitespace, so `example.com/blog/x` and `/blog/x` inside inline code do not.
 * Slugs are lowercase ASCII words and hyphens (percent-encoded at most), so a
 * `。`, `）` or sentence-ending `.` right after one ends it.
 */
const REFERENCE_PATTERN = new RegExp(
  String.raw`(?:https?:\/\/(?:www\.)?suzuuuuu09\.com|(?<=^|[\s(<"'[|]))` +
    String.raw`\/(?:(blog|product)\/([\w%-]+)|(${FIXED_PAGE_PATTERN}))\/?(?![\w%/-])`,
  "gm",
);

const FENCED_CODE = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm;
const INLINE_CODE = /`[^`\n]+`/g;

// A URL quoted in code is shown, not linked, so it is no reference.
function withoutCode(body: string): string {
  return body.replace(FENCED_CODE, "").replace(INLINE_CODE, "");
}

export function findReferencedPaths(body: string): Set<string> {
  const paths = new Set<string>();

  for (const match of withoutCode(body).matchAll(REFERENCE_PATTERN)) {
    const [, collection, slug, fixedPage] = match;
    paths.add(collection && slug ? `/${collection}/${normalizeSlug(slug)}` : `/${fixedPage}`);
  }

  return paths;
}
