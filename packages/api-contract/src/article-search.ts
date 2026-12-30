import type { ArticleStatus, ArticleSummary, ArticleType } from "./schemas";

export interface ArticleFilter {
  query?: string;
  type?: ArticleType;
  status?: ArticleStatus;
  hasDraft?: boolean;
  tag?: string;
}

/** A listed article; `body` is there only when the list was asked for it (ADR-109). */
export type ArticleListItem = ArticleSummary & { body?: string };

function searchTextOf(filter: ArticleFilter): string {
  return filter.query?.trim().toLowerCase() ?? "";
}

/** The body is not looked at, so the `[[` completion offers articles by name only. */
export function matchesArticleFilter(article: ArticleSummary, filter: ArticleFilter): boolean {
  if (filter.type && article.type !== filter.type) {
    return false;
  }
  if (filter.status && article.status !== filter.status) {
    return false;
  }
  if (filter.hasDraft !== undefined && article.hasDraft !== filter.hasDraft) {
    return false;
  }
  if (filter.tag && !article.tags.includes(filter.tag)) {
    return false;
  }

  const search = searchTextOf(filter);
  if (!search) {
    return true;
  }
  return [article.id, article.title, article.slug].some((value) =>
    value.toLowerCase().includes(search),
  );
}

/**
 * Shared by the API (which the CLI goes through) and the web list, so both find
 * the same articles for the same conditions. Articles that match only in their
 * body come after the others, so they never push a title match down (ADR-109).
 */
export function searchArticles<T extends ArticleListItem>(
  articles: T[],
  filter: ArticleFilter,
  compare: (a: T, b: T) => number,
): T[] {
  const named = articles.filter((article) => matchesArticleFilter(article, filter)).sort(compare);

  const search = searchTextOf(filter);
  if (!search) {
    return named;
  }

  const alreadyFound = new Set(named);
  const conditionsWithoutQuery = { ...filter, query: undefined };
  const bodyOnly = articles
    .filter(
      (article) =>
        !alreadyFound.has(article) &&
        matchesArticleFilter(article, conditionsWithoutQuery) &&
        article.body?.toLowerCase().includes(search),
    )
    .sort(compare);

  return [...named, ...bodyOnly];
}

// The API's order and the web list's default order, kept as one so they agree.
export function compareByRecentUpdate(a: ArticleSummary, b: ArticleSummary): number {
  return b.updatedAt.localeCompare(a.updatedAt);
}
