import {
  type CmsErrorCode,
  type CreatableArticleType,
  readFrontmatter,
} from "@cms/api-contract/schemas";

export const SLUG_FORMAT_MESSAGE =
  "slug は半角英小文字・数字と、間に挟む1つのハイフンだけで指定してください。";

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

export function defaultSlugOf(articleId: string, frontmatterRaw: string): string {
  const read = readFrontmatter(frontmatterRaw);
  if (read.ok && typeof read.fields.slug === "string" && read.fields.slug) {
    return read.fields.slug;
  }
  return (articleId.split("/").at(-1) ?? articleId).replace(/\.md$/, "");
}
