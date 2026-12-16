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
  window.history.replaceState(null, "", "/edit");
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
    onMain: false,
    revision: "r1",
    updatedAt: "2026-12-06T00:00:00Z",
    updatedBy: "web",
  };
}

const ARTICLES = [
  article("blog/a.md", "blog", "ブログ記事A"),
  article("blog/b.md", "blog", "ブログ記事B"),
  article("product/c.md", "product", "作品記事"),
];

function renderList() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      createElement(ArticleList, {
        articles: ARTICLES,
        currentId: null,
        currentType: null,
        unsyncedIds: new Set<string>(),
      }),
    ),
  );
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });

  const tab = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((button) => button.textContent === label);
  const search = (text: string) => {
    const field = host.querySelector<HTMLInputElement>('input[type="search"]');
    if (!field) {
      throw new Error("search field not found");
    }
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, text);
    act(() => field.dispatchEvent(new Event("input", { bubbles: true })));
  };

  return { host, tab, search };
}

const rowClasses = (host: HTMLElement) =>
  Array.from(host.querySelectorAll("li")).map((row) => row.className);

describe("article list motion", () => {
  it("staggers rows on first arrival, then moves the tab selection without restaggering on search", async () => {
    const { host, tab, search } = renderList();

    // First arrival: rows carry the entrance class.
    expect(rowClasses(host).every((name) => name.includes("list-row-enter"))).toBe(true);
    expect(tab("ブログ")?.getAttribute("aria-pressed")).toBe("true");
    expect(tab("作品")?.getAttribute("aria-pressed")).toBe("false");

    // Let the entrance window close (600ms), then narrow and widen the
    // search: rows that unmount and remount must not animate again.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 650));
    });
    search("ブログ記事A");
    expect(host.querySelectorAll("li")).toHaveLength(1);
    search("");
    expect(host.querySelectorAll("li")).toHaveLength(2);
    expect(rowClasses(host).some((name) => name.includes("list-row-enter"))).toBe(false);

    // Switching the type tab is a new generation and moves the selection.
    act(() => tab("作品")?.click());
    expect(tab("作品")?.getAttribute("aria-pressed")).toBe("true");
    expect(tab("ブログ")?.getAttribute("aria-pressed")).toBe("false");
    expect(rowClasses(host).every((name) => name.includes("list-row-enter"))).toBe(true);
  });
});
