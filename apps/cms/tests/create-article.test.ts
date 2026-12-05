import { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createMockArticleHandlers } from "@/server/mock/article-store";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };

describe("creating an article", () => {
  it("starts a blog draft from the template with only the slug given", async () => {
    const handlers = createMockArticleHandlers();

    const created = await handlers.createArticle(web, { type: "blog", slug: "new-post" });

    expect(created.id).toBe("blog/new-post.md");
    expect(created.status).toBe("draft");
    expect(created.title).toBe("");
    expect(created.frontmatter).toMatchObject({ title: null, slug: "new-post", author: "suzu" });
    expect(created.body).toBe("## 概要\n");
  });

  it("refuses a slug another article in the collection already uses", async () => {
    const handlers = createMockArticleHandlers();
    await handlers.createArticle(web, { type: "blog", slug: "first" });

    const again = handlers.createArticle(web, { type: "blog", slug: "first" });

    await expect(again).rejects.toMatchObject({ status: 409, code: "SLUG_ALREADY_USED" });
    await expect(again).rejects.toBeInstanceOf(CmsApiHttpError);
  });
});
