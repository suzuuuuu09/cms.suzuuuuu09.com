import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createMockArticleHandlers } from "@/server/mock/article-store";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };

describe("backlinks", () => {
  it("lists the articles that refer to an article, and not the others", async () => {
    const handlers = createMockArticleHandlers();
    const target = await handlers.createArticle(web, { type: "product", slug: "my-game" });
    await handlers.createArticle(web, {
      type: "blog",
      slug: "exhibit",
      title: "出展記録",
      body: "作ったゲーム\n\nhttps://suzuuuuu09.com/product/my-game\n",
    });
    await handlers.createArticle(web, { type: "blog", slug: "unrelated", body: "関係ない記事" });

    const backlinks = await handlers.listBacklinks(web, { id: target.id });

    expect(backlinks.map((article) => article.title)).toEqual(["出展記録"]);
  });

  it("does not count an article referring to itself", async () => {
    const handlers = createMockArticleHandlers();
    const self = await handlers.createArticle(web, {
      type: "blog",
      slug: "self",
      body: "[この記事](/blog/self)",
    });

    expect(await handlers.listBacklinks(web, { id: self.id })).toEqual([]);
  });
});
