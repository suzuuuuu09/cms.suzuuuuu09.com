import type { CmsRpcClient } from "@cms/api-contract/client";
import type { ArticleListItem } from "@cms/api-contract/schemas";
import { formatApiErrorDisplay } from "./api-error-display";
import { ApiResponseError, parseApiErrorResponse } from "./sync-polling";

// The API pages its results, so the cursor is followed to the end; otherwise
// articles past the first page could never be opened from the list.
export async function listAllArticles(
  client: CmsRpcClient,
  { removed = false } = {},
): Promise<ArticleListItem[]> {
  const articles: ArticleListItem[] = [];
  let cursor: string | undefined;

  do {
    const res = await client.api.articles.$get({
      query: { limit: "100", cursor, includeBody: "true", ...(removed ? { removed: "true" } : {}) },
    });
    if (!res.ok) {
      const parsed = await parseApiErrorResponse(res);
      throw new ApiResponseError(parsed, formatApiErrorDisplay(parsed));
    }
    const page = await res.json();
    articles.push(...page.data);
    cursor = page.meta.nextCursor ?? undefined;
  } while (cursor);

  return articles;
}
