import type { CmsRpcClient } from "@cms/api-contract/client";
import type { ArticleSummary } from "@cms/api-contract/schemas";

// The API pages its results, so the cursor is followed to the end; otherwise
// articles past the first page could never be opened from the list.
export async function listAllArticles(client: CmsRpcClient): Promise<ArticleSummary[]> {
  const articles: ArticleSummary[] = [];
  let cursor: string | undefined;

  do {
    const res = await client.api.articles.$get({ query: { limit: "100", cursor } });
    if (!res.ok) {
      throw new Error(`Article list request failed with ${res.status}`);
    }
    const page = await res.json();
    articles.push(...page.data);
    cursor = page.meta.nextCursor ?? undefined;
  } while (cursor);

  return articles;
}
