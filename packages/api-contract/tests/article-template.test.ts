import { describe, expect, it } from "vite-plus/test";
import { buildNewArticle, findCreateConflict } from "../src/article-template";

describe("buildNewArticle", () => {
  it("copies the blog template verbatim, filling in only the slug", () => {
    const article = buildNewArticle({ type: "blog", slug: "first-post" });

    expect(article.frontmatterRaw).toBe(
      "title:\nslug: first-post\nauthor: suzu\nemoji: 🗒️\ndescription:\ncategory:\ntags:\nisPublish: false\npublishDate:\nupdateDate:\n",
    );
    expect(article.body).toBe("## 概要\n");
  });

  it("copies the product template verbatim with an empty body", () => {
    const article = buildNewArticle({ type: "product", slug: "my-app" });

    expect(article.frontmatterRaw).toBe(
      "title:\nauthor: suzu\nslug: my-app\ntags:\nthumbnail:\ncarousel:\ndescription:\nisPublish: false\npublishDate:\nupdateDate:\n",
    );
    expect(article.body).toBe("");
  });

  it("puts the given title and tags in the template's own places", () => {
    const article = buildNewArticle({
      type: "blog",
      slug: "with-fields",
      title: "  タイトル  ",
      tags: ["cms"],
      body: "本文\n",
    });

    expect(article.frontmatterRaw).toMatch(/^title: タイトル\nslug: with-fields\n/);
    expect(article.frontmatterRaw).toContain("\ntags:\n  - cms\nisPublish: false\n");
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
