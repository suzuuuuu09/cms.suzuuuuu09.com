// @vitest-environment happy-dom
import type { ArticleSummary, ArticleType } from "@cms/api-contract/schemas";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { ArticleList } from "@/components/article-list";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function article(id: string, type: ArticleType, title: string): ArticleSummary {
  return {
    id,
    type,
    slug: id,
    title,
    tags: [],
    status: "draft",
    hasDraft: true,
    revision: "r1",
    updatedAt: "2026-12-06T00:00:00Z",
    updatedBy: "web",
  };
}

const articles = [
  article("blog/a.md", "blog", "ブログ記事"),
  article("product/b.md", "product", "作品記事"),
  article("about.md", "page", "自己紹介"),
];

function renderList(currentType: ArticleType | null = null) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      createElement(ArticleList, {
        articles,
        currentId: null,
        currentType,
        unsyncedIds: new Set<string>(),
      }),
    ),
  );
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });

  return {
    titles: () => Array.from(host.querySelectorAll("li .font-medium"), (el) => el.textContent),
    choose: (label: string) =>
      act(() =>
        Array.from(host.querySelectorAll("button"))
          .find((button) => button.textContent === label)
          ?.click(),
      ),
  };
}

describe("article list categories", () => {
  it("shows only blog posts at first", () => {
    expect(renderList().titles()).toEqual(["ブログ記事"]);
  });

  it("shows only the chosen kind of article", () => {
    const list = renderList();

    list.choose("作品");
    expect(list.titles()).toEqual(["作品記事"]);

    list.choose("固定ページ");
    expect(list.titles()).toEqual(["自己紹介"]);
  });

  it("opens on the category of the article being edited", () => {
    expect(renderList("page").titles()).toEqual(["自己紹介"]);
  });
});
