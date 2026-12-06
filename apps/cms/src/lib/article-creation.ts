import type { CmsErrorCode, CreatableArticleType } from "@cms/api-contract/schemas";

export const SLUG_FORMAT_MESSAGE =
  "slug は半角英小文字・数字と、間に挟む1つのハイフンだけで指定してください。";

/**
 * Separates creation rejection reasons because a used slug needs a new slug,
 * whereas an existing file may be the article to open instead.
 */
export function describeCreateError(
  code: CmsErrorCode | undefined,
  type: CreatableArticleType,
  slug: string,
  fallback = "記事を作成できませんでした。",
): string {
  switch (code) {
    case "SLUG_ALREADY_USED":
      return `この slug は ${type} の別の記事で使われています。`;
    case "ARTICLE_ALREADY_EXISTS":
      return `${type}/${slug}.md が既にあります。`;
    case "VALIDATION_ERROR":
      return SLUG_FORMAT_MESSAGE;
    default:
      return fallback;
  }
}
