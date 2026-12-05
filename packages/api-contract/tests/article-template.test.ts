import { describe, expect, it } from "vite-plus/test";
import { buildNewArticle, findCreateConflict } from "../src/article-template";

describe("buildNewArticle", () => {
  it("fills a new blog article from the blog template, blanks left as null", () => {
    const article = buildNewArticle({ type: "blog", slug: "first-post" });

    expect(Object.keys(article.frontmatter)).toEqual([
      "title",
      "slug",
      "author",
      "emoji",
      "description",
      "category",
      "tags",
      "isPublish",
      "publishDate",
      "updateDate",
    ]);
    expect(article.frontmatter).toMatchObject({
      title: null,
      slug: "first-post",
      author: "suzu",
      emoji: "🗒️",
      category: null,
      tags: null,
      isPublish: false,
    });
    expect(article.body).toBe("## 概要\n");
  });

  it("fills a new product article from the product template with an empty body", () => {
    const article = buildNewArticle({ type: "product", slug: "my-app" });

    expect(Object.keys(article.frontmatter)).toEqual([
      "title",
      "author",
      "slug",
      "tags",
      "thumbnail",
      "carousel",
      "description",
      "isPublish",
      "publishDate",
      "updateDate",
    ]);
    expect(article.frontmatter).toMatchObject({ thumbnail: null, carousel: null });
    expect(article.body).toBe("");
  });

  it("uses the given title, tags and body without reordering the template", () => {
    const article = buildNewArticle({
      type: "blog",
      slug: "with-fields",
      title: "  タイトル  ",
      tags: ["cms"],
      body: "本文\n",
    });

    expect(Object.keys(article.frontmatter)[0]).toBe("title");
    expect(article.frontmatter).toMatchObject({ title: "タイトル", tags: ["cms"] });
    expect(article.body).toBe("本文\n");
  });
});

describe("findCreateConflict", () => {
  const existing = [
    { id: "blog/日本語の記事.md", type: "blog", slug: "taken" },
    { id: "blog/Old-Name.md", type: "blog", slug: "something-else" },
    { id: "product/taken-elsewhere.md", type: "product", slug: "shared" },
  ];

  it("allows a slug and file name that nothing in the collection uses", () => {
    expect(findCreateConflict(existing, "blog", "fresh")).toBeNull();
  });

  it("rejects a slug already used by an article with a different file name", () => {
    expect(findCreateConflict(existing, "blog", "taken")).toBe("slug-in-use");
  });

  it("compares slugs the way the site's duplicate check does", () => {
    const legacy = [{ id: "blog/a.md", type: "blog", slug: " /Taken " }];
    expect(findCreateConflict(legacy, "blog", "taken")).toBe("slug-in-use");
  });

  it("rejects a file name that differs from an existing one only by case", () => {
    expect(findCreateConflict(existing, "blog", "old-name")).toBe("file-exists");
  });

  it("allows the same slug in the other collection", () => {
    expect(findCreateConflict(existing, "blog", "shared")).toBeNull();
  });
});
