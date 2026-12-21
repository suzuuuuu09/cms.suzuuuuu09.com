// @vitest-environment happy-dom
import { CompletionContext } from "@codemirror/autocomplete";
import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import type { ArticleListItem, ArticleType } from "@cms/api-contract/schemas";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { completeArticleReference } from "@/lib/article-reference-completion";

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) {
    view.destroy();
  }
});

function article(id: string, type: ArticleType, slug: string, title: string): ArticleListItem {
  return {
    id,
    type,
    slug,
    title,
    tags: [],
    status: "published",
    hasDraft: false,
    onMain: true,
    revision: "r1",
    updatedAt: "2026-12-06T00:00:00Z",
    updatedBy: "web",
  };
}

const articles = [
  article(
    "blog/東京ゲームショウ2025.md",
    "blog",
    "exhibit-tgs-2025",
    "東京ゲームショウ2025に出展した",
  ),
  {
    ...article("product/ARM STRIKE.md", "product", "arm-strike", "ARM STRIKE"),
    body: "展示会のために作った。",
  },
  article("profile.md", "page", "profile", "プロフィール"),
];

/** `|` marks the cursor. */
function complete(textWithCursor: string) {
  const cursor = textWithCursor.indexOf("|");
  const view = new EditorView({
    state: EditorState.create({
      doc: textWithCursor.replace("|", ""),
      selection: EditorSelection.cursor(cursor),
      extensions: [markdown()],
    }),
    parent: document.body,
  });
  views.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 1000);

  const result = completeArticleReference(
    new CompletionContext(view.state, cursor, false),
    articles,
  );
  return { view, result };
}

function pick(
  view: EditorView,
  result: NonNullable<ReturnType<typeof complete>["result"]>,
  label: string,
) {
  const option = result.options.find((candidate) => candidate.label === label);
  if (typeof option?.apply !== "function") {
    throw new Error(`no option ${label}`);
  }
  option.apply(view, option, result.from, view.state.selection.main.head);
}

describe("article reference completion", () => {
  it("offers nothing until [[ is typed", () => {
    expect(complete("ARM|").result).toBeNull();
  });

  it("finds articles by title or slug", () => {
    expect(complete("[[ARM|").result?.options.map((o) => o.label)).toEqual(["ARM STRIKE"]);
    expect(complete("[[tgs|").result?.options.map((o) => o.label)).toEqual([
      "東京ゲームショウ2025に出展した",
    ]);
  });

  it("does not offer an article for a word only its body has", () => {
    expect(complete("[[展示会|").result?.options).toEqual([]);
  });

  it("replaces [[ with the article's full URL, which the site shows as a link card", () => {
    const { view, result } = complete("前回の出展\n\n[[ARM|");
    pick(view, result!, "ARM STRIKE");

    expect(view.state.doc.toString()).toBe(
      "前回の出展\n\nhttps://suzuuuuu09.com/product/arm-strike",
    );
  });

  it("removes the ]] that bracket closing added", () => {
    const { view, result } = complete("[[ARM|]]");
    pick(view, result!, "ARM STRIKE");

    expect(view.state.doc.toString()).toBe("https://suzuuuuu09.com/product/arm-strike");
  });

  it("puts the URL on a line of its own when picked mid-sentence", () => {
    const { view, result } = complete("前回の[[ARM|の続き");
    pick(view, result!, "ARM STRIKE");

    expect(view.state.doc.toString()).toBe(
      "前回の\nhttps://suzuuuuu09.com/product/arm-strike\nの続き",
    );
  });

  it("offers nothing inside code", () => {
    expect(complete("```\n[[ARM|\n```").result).toBeNull();
  });

  it("leaves out pages that have no URL of their own", () => {
    expect(complete("[[|").result?.options.map((o) => o.label)).not.toContain("プロフィール");
  });
});
