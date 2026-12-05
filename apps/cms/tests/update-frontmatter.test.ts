import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createMockArticleHandlers } from "@/server/mock/article-store";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };

async function newBlogDraft() {
  const handlers = createMockArticleHandlers();
  const created = await handlers.createArticle(web, { type: "blog", slug: "draft" });
  return { handlers, created };
}

describe("saving frontmatter as YAML text", () => {
  it("stores the YAML exactly as sent, comments and unknown fields included", async () => {
    const { handlers, created } = await newBlogDraft();
    const frontmatterRaw = `# メモ\n${created.frontmatterRaw}customUnknownField: keep\n`;

    const saved = await handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      frontmatterRaw,
    });

    expect(saved.frontmatterRaw).toBe(frontmatterRaw);
    const reloaded = await handlers.getArticle(web, { id: created.id, ref: "draft" });
    expect(reloaded.frontmatterRaw).toBe(frontmatterRaw);
  });

  it("shows the saved title and tags in the article list", async () => {
    const { handlers, created } = await newBlogDraft();

    await handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      frontmatterRaw: "title: 新しい記事\nslug: draft\ntags:\n  - cms\n",
    });

    const list = await handlers.listArticles(web, { limit: 20, query: "新しい" });
    expect(list.items).toEqual([expect.objectContaining({ title: "新しい記事", tags: ["cms"] })]);
  });

  it("refuses a contradiction and names the field", async () => {
    const { handlers, created } = await newBlogDraft();

    const saving = handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      frontmatterRaw: "category: diary\n",
    });

    await expect(saving).rejects.toMatchObject({
      status: 422,
      code: "INVALID_FRONTMATTER",
      details: { issues: [expect.objectContaining({ field: "category" })] },
    });
  });

  it("refuses to move a published article to another slug", async () => {
    const handlers = createMockArticleHandlers();
    const published = await handlers.getArticle(web, {
      id: "product/sample-project.md",
      ref: "main",
    });

    const saving = handlers.updateArticle(web, {
      id: published.id,
      revision: published.revision,
      frontmatterRaw: published.frontmatterRaw.replace("slug: sample-project", "slug: moved"),
    });

    await expect(saving).rejects.toMatchObject({ code: "INVALID_FRONTMATTER" });
  });

  it("refuses to clear publishedOnce, so the slug cannot be unlocked in two saves", async () => {
    const handlers = createMockArticleHandlers();
    const published = await handlers.getArticle(web, {
      id: "product/sample-project.md",
      ref: "main",
    });

    const saving = handlers.updateArticle(web, {
      id: published.id,
      revision: published.revision,
      frontmatterRaw: published.frontmatterRaw.replace("publishedOnce: true\n", ""),
    });

    await expect(saving).rejects.toMatchObject({
      code: "INVALID_FRONTMATTER",
      details: { issues: [expect.objectContaining({ field: "publishedOnce" })] },
    });
  });

  it("keeps the rest of the YAML when only the title field is updated", async () => {
    const { handlers, created } = await newBlogDraft();

    const saved = await handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      title: "題名",
    });

    expect(saved.frontmatterRaw).toBe(created.frontmatterRaw.replace("title:\n", "title: 題名\n"));
  });
});
