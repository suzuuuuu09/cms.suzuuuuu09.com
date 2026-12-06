import type { ArticleStatus, ArticleSummary, ArticleType } from "./schemas";

export interface ArticleFilter {
  query?: string;
  type?: ArticleType;
  status?: ArticleStatus;
  tag?: string;
}

// Shared by the API (which the CLI goes through) and the web list, so both
// find the same articles for the same conditions. The body is not searched:
// with GitHub behind the API that would mean fetching every article.
export function matchesArticleFilter(article: ArticleSummary, filter: ArticleFilter): boolean {
  if (filter.type && article.type !== filter.type) {
    return false;
  }
  if (filter.status && article.status !== filter.status) {
    return false;
  }
  if (filter.tag && !article.tags.includes(filter.tag)) {
    return false;
  }

  const search = filter.query?.trim().toLowerCase();
  if (!search) {
    return true;
  }
  return [article.id, article.title, article.slug].some((value) =>
    value.toLowerCase().includes(search),
  );
}

// The API's order and the web list's default order, kept as one so they agree.
export function compareByRecentUpdate(a: ArticleSummary, b: ArticleSummary): number {
  return b.updatedAt.localeCompare(a.updatedAt);
}
