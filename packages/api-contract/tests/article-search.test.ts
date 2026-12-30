import { describe, expect, it } from "vite-plus/test";
import { type ArticleListItem, compareByRecentUpdate, searchArticles } from "../src/schemas";

function article(slug: string, updatedAt: string, extra: Partial<ArticleListItem> = {}) {
  return {
    id: `blog/${slug}.md`,
    type: "blog",
    slug,
    title: slug,
    tags: [],
    status: "draft",
    hasDraft: true,
    onMain: false,
    revision: "r1",
    updatedAt,
    updatedBy: "web",
    ...extra,
  } satisfies ArticleListItem;
}

const articles = [
  article("astro-old", "2026-01-01", { body: "古い記事" }),
  article("notes", "2026-09-01", { body: "Astro のメモ", tags: ["memo"] }),
  article("astro-new", "2026-02-01", { body: "astro の新しい記事" }),
  article("diary", "2026-10-01", { body: "日記。astro も使う" }),
];

function search(filter: Parameters<typeof searchArticles>[1], items: ArticleListItem[] = articles) {
  return searchArticles(items, filter, compareByRecentUpdate).map((item) => item.slug);
}

describe("searchArticles", () => {
  it("finds an article by a word only its body has", () => {
    expect(search({ query: "日記" })).toEqual(["diary"]);
  });

  it("keeps ID, title and slug matches first in their order, and adds body matches after", () => {
    expect(search({ query: " ASTRO " })).toEqual(["astro-new", "astro-old", "diary", "notes"]);
  });

  it("applies the other conditions to body matches too", () => {
    expect(search({ query: "astro", tag: "memo" })).toEqual(["notes"]);
    expect(search({ query: "日記", type: "product" })).toEqual([]);
  });

  it("separates articles with a draft in progress from the others", () => {
    const items = [
      article("editing", "2026-03-01", { status: "published" }),
      article("page", "2026-02-01", { hasDraft: false }),
    ];

    expect(search({ hasDraft: true }, items)).toEqual(["editing"]);
    expect(search({ hasDraft: false }, items)).toEqual(["page"]);
  });

  it("lists every article in order for a blank query", () => {
    expect(search({ query: "  " })).toEqual(["diary", "notes", "astro-new", "astro-old"]);
  });

  it("still searches by name when the list came without bodies", () => {
    const withoutBodies = articles.map(({ body: _body, ...item }) => item);

    expect(search({ query: "astro" }, withoutBodies)).toEqual(["astro-new", "astro-old"]);
  });
});
