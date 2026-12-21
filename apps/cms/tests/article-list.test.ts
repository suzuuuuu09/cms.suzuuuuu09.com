// @vitest-environment happy-dom
import type { ArticleListItem, ArticleSummary, ArticleType } from "@cms/api-contract/schemas";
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
  window.history.replaceState(null, "", "/edit");
});

function article(
  id: string,
  type: ArticleType,
  title: string,
  extra: Partial<ArticleListItem> = {},
): ArticleListItem {
  return {
    id,
    type,
    slug: id,
    title,
    tags: [],
    status: "draft",
    hasDraft: true,
    onMain: false,
    revision: "r1",
    updatedAt: "2026-12-06T00:00:00Z",
    updatedBy: "web",
    ...extra,
  };
}

const defaultArticles = [
  article("blog/a.md", "blog", "ブログ記事"),
  article("product/b.md", "product", "作品記事"),
  article("about.md", "page", "自己紹介"),
];

function renderList(
  currentType: ArticleType | null = null,
  articles: ArticleSummary[] = defaultArticles,
  loadRemovedArticles?: () => Promise<ArticleSummary[]>,
) {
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
        loadRemovedArticles,
      }),
    ),
  );
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });

  return {
    host,
    titles: () =>
      Array.from(host.querySelectorAll("li a > span:first-child"), (el) => el.textContent),
    choose: (label: string) =>
      act(() =>
        Array.from(host.querySelectorAll("button"))
          .find((button) => button.textContent === label)
          ?.click(),
      ),
    search: (text: string) => change('input[type="search"]', text),
    select: (label: string, value: string) => change(`select[aria-label="${label}"]`, value),
    options: (label: string) =>
      Array.from(
        host.querySelectorAll(`select[aria-label="${label}"] option`),
        (el) => el.textContent,
      ),
    firstHref: () => host.querySelector("li a")?.getAttribute("href"),
    text: () => host.textContent ?? "",
  };

  function change(selector: string, value: string) {
    const field = host.querySelector<HTMLInputElement | HTMLSelectElement>(selector);
    if (!field) {
      throw new Error(`${selector} not found`);
    }
    // React tracks the value itself, so the native setter is needed for onChange to fire.
    const prototype = Object.getPrototypeOf(field) as object;
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value);
    act(() =>
      field.dispatchEvent(
        new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }),
      ),
    );
  }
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

const blogPosts = [
  article("blog/old.md", "blog", "いろは", {
    slug: "old-post",
    tags: ["astro"],
    status: "published",
    hasDraft: false,
    updatedAt: "2026-01-01T00:00:00Z",
  }),
  article("blog/new.md", "blog", "あいう", {
    slug: "new-post",
    tags: ["cms"],
    status: "draft",
    updatedAt: "2026-06-01T00:00:00Z",
  }),
  article("blog/hidden.md", "blog", "かきく", {
    slug: "hidden-post",
    tags: ["astro", "cms"],
    status: "unpublished",
    hasDraft: true,
    updatedAt: "2026-03-01T00:00:00Z",
  }),
];

describe("finding articles in the list", () => {
  it("lists the most recently updated first", () => {
    expect(renderList(null, blogPosts).titles()).toEqual(["あいう", "かきく", "いろは"]);
  });

  it("finds articles by title, slug or ID", () => {
    const list = renderList(null, blogPosts);

    list.search("いろ");
    expect(list.titles()).toEqual(["いろは"]);

    list.search("NEW-POST");
    expect(list.titles()).toEqual(["あいう"]);

    list.search("blog/hidden");
    expect(list.titles()).toEqual(["かきく"]);
  });

  it("finds an article by a word only its body has", () => {
    const list = renderList(null, [
      ...blogPosts,
      article("blog/body.md", "blog", "さしす", { body: "本文だけの合言葉" }),
    ]);

    list.search("合言葉");
    expect(list.titles()).toEqual(["さしす"]);
  });

  it("narrows by publication status and tag", () => {
    const list = renderList(null, blogPosts);

    list.select("公開状態", "unpublished");
    expect(list.titles()).toEqual(["かきく"]);

    list.select("公開状態", "");
    list.select("タグ", "astro");
    expect(list.titles()).toEqual(["かきく", "いろは"]);
  });

  it("offers only the tags used by the chosen kind of article", () => {
    expect(renderList(null, blogPosts).options("タグ")).toEqual(["すべてのタグ", "astro", "cms"]);
  });

  it("sorts oldest first or by title", () => {
    const list = renderList(null, blogPosts);

    list.select("並び替え", "updated-asc");
    expect(list.titles()).toEqual(["いろは", "かきく", "あいう"]);

    list.select("並び替え", "title");
    expect(list.titles()).toEqual(["あいう", "いろは", "かきく"]);
  });

  it("says so when nothing matches", () => {
    const list = renderList(null, blogPosts);

    list.search("存在しない");
    expect(list.text()).toContain("条件に合う記事はありません。");
  });

  it("does not offer unpublished for fixed pages", () => {
    const list = renderList();

    list.choose("固定ページ");
    expect(list.options("公開状態")).toEqual(["すべての状態", "下書き", "公開済み"]);
  });

  it("shows each article's publication state as a badge", () => {
    const { host } = renderList(null, blogPosts);
    const rowsByTitle = new Map(
      [...host.querySelectorAll("li")].map((row) => [
        row.querySelector("li a > span:first-child")?.textContent ??
          row.querySelector("a > span:first-child")?.textContent,
        row.textContent ?? "",
      ]),
    );

    expect(rowsByTitle.get("いろは")).toContain("公開済み");
    expect(rowsByTitle.get("かきく")).toContain("非公開");
    expect(rowsByTitle.get("あいう")).toContain("下書き");
  });

  it("marks released articles that have unreleased edits", () => {
    const text = renderList(null, blogPosts).text();

    expect(text.match(/編集中/g)).toHaveLength(1);
  });
});

describe("keeping the list conditions across page loads", () => {
  it("carries the conditions into the link that opens an article", () => {
    const list = renderList(null, blogPosts);

    list.search("いろ");
    list.select("並び替え", "title");

    const href = new URL(list.firstHref() ?? "", "http://localhost");
    expect(href.pathname).toBe("/edit");
    expect(href.searchParams.get("id")).toBe("blog/old.md");
    expect(href.searchParams.get("q")).toBe("いろ");
    expect(href.searchParams.get("sort")).toBe("title");
  });

  it("restores the conditions from the address", () => {
    window.history.replaceState(null, "", "/edit?id=blog/new.md&q=%E3%81%84&tag=astro");

    const list = renderList(null, blogPosts);

    expect(list.titles()).toEqual(["いろは"]);
  });

  it("ignores conditions from the address that the chosen kind of article cannot meet", () => {
    window.history.replaceState(null, "", "/edit?type=page&status=unpublished&tag=astro");

    expect(renderList().titles()).toEqual(["自己紹介"]);
  });

  it("falls back to the newest first for an unknown order in the address", () => {
    window.history.replaceState(null, "", "/edit?sort=toString");

    expect(renderList(null, blogPosts).titles()).toEqual(["あいう", "かきく", "いろは"]);
  });

  it("does not let a tag from another kind of article empty the list", () => {
    const list = renderList(null, [...blogPosts, ...defaultArticles]);

    list.select("タグ", "astro");
    list.choose("作品");

    expect(list.titles()).toEqual(["作品記事"]);
  });

  it("keeps the open article in the address while the conditions change", () => {
    window.history.replaceState(null, "", "/edit?id=blog/new.md");
    const list = renderList(null, blogPosts);

    list.select("公開状態", "draft");

    const params = new URLSearchParams(window.location.search);
    expect(params.get("id")).toBe("blog/new.md");
    expect(params.get("status")).toBe("draft");
  });
});

describe("removed articles in the list", () => {
  const removed = [
    article("blog/gone.md", "blog", "破棄した記事", { hasDraft: false }),
    article("product/old.md", "product", "削除した作品", { hasDraft: false }),
  ];

  it("fetches them only once chosen, and lists them in place of live articles", async () => {
    let loads = 0;
    const list = renderList(null, defaultArticles, async () => {
      loads += 1;
      return removed;
    });
    expect(loads).toBe(0);

    list.select("公開状態", "removed");
    await act(async () => {});

    expect(loads).toBe(1);
    expect(list.titles()).toEqual(["破棄した記事"]);
    expect(list.firstHref()).toContain("removed=1");
    list.choose("作品");
    expect(list.titles()).toEqual(["削除した作品"]);
  });

  it("keeps the keyword but not the tag, which live articles alone have", async () => {
    const list = renderList(
      null,
      [article("blog/a.md", "blog", "ブログ記事", { tags: ["cms"] })],
      async () => [...removed, article("blog/kept.md", "blog", "残った案", { hasDraft: false })],
    );
    list.select("タグ", "cms");

    list.select("公開状態", "removed");
    await act(async () => {});
    list.search("破棄");

    expect(list.titles()).toEqual(["破棄した記事"]);
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="タグ"]')?.disabled).toBe(
      true,
    );
  });

  it("drops the earlier error when choosing them again succeeds", async () => {
    let loads = 0;
    const list = renderList(null, defaultArticles, async () => {
      loads += 1;
      if (loads === 1) {
        throw new Error("offline");
      }
      return removed;
    });
    list.select("公開状態", "removed");
    await act(async () => {});
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "通信できませんでした。電波の良い場所で、もう一度お試しください。",
    );

    list.select("公開状態", "");
    list.select("公開状態", "removed");
    await act(async () => {});

    expect(list.titles()).toEqual(["破棄した記事"]);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("refetches the removed articles when the reload button is pressed", async () => {
    let loads = 0;
    const list = renderList(null, defaultArticles, async () => {
      loads += 1;
      if (loads === 1) {
        throw new Error("offline");
      }
      return removed;
    });
    list.select("公開状態", "removed");
    await act(async () => {});
    expect(list.host.querySelector('[role="alert"]')?.textContent).toContain(
      "破棄・削除済みの記事を取得できませんでした。",
    );

    list.choose("再読み込み");
    await act(async () => {});

    expect(loads).toBe(2);
    expect(list.titles()).toEqual(["破棄した記事"]);
    expect(list.host.querySelector('[role="alert"]')).toBeNull();
  });

  it("is not offered without a way to fetch them", () => {
    expect(renderList().options("公開状態")).not.toContain("破棄・削除済み");
  });
});
