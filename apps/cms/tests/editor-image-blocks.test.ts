// @vitest-environment happy-dom
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  dimensionCache,
  parseWikiImageTarget,
  PUBLIC_ASSET_BASE_URL,
  resetEditorImageCachesForTest,
  resolvedSourceCache,
  resolveEditorImageSources,
  wikiImageBlocks,
} from "@/lib/editor-image-blocks";

const DRAFT_BASENAME = "slug-1700000000000.webp";
const DRAFT_API_URL = `/api/assets?key=${encodeURIComponent(`assets/${DRAFT_BASENAME}`)}`;
const DRAFT_PUBLIC_URL = `${PUBLIC_ASSET_BASE_URL}${DRAFT_BASENAME}`;

const views: EditorView[] = [];

beforeEach(() => {
  resetEditorImageCachesForTest();
});

afterEach(() => {
  for (const view of views.splice(0)) {
    view.destroy();
  }
  resetEditorImageCachesForTest();
});

function openEditor(doc: string) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      // Same GFM base Atomic Editor mounts, so tables parse as Table nodes.
      extensions: [
        markdown({ base: markdownLanguage }),
        wikiImageBlocks(),
        EditorState.allowMultipleSelections.of(true),
      ],
    }),
    parent: document.body,
  });
  ensureSyntaxTree(view.state, view.state.doc.length, 1000);
  views.push(view);
  return view;
}

function widgetImages(view: EditorView): HTMLImageElement[] {
  return [...view.dom.querySelectorAll<HTMLImageElement>(".cm-wiki-image img")];
}

function widgetWraps(view: EditorView): HTMLElement[] {
  return [...view.dom.querySelectorAll<HTMLElement>(".cm-wiki-image")];
}

function fireError(img: HTMLImageElement) {
  img.dispatchEvent(new Event("error"));
}

function fireLoad(img: HTMLImageElement) {
  img.dispatchEvent(new Event("load"));
}

describe("parseWikiImageTarget", () => {
  it("parses a plain basename embed", () => {
    expect(parseWikiImageTarget("![[photo.png]]")).toEqual({
      basename: "photo.png",
      alt: "photo.png",
    });
    expect(parseWikiImageTarget("photo.png")).toEqual({ basename: "photo.png", alt: "photo.png" });
  });

  it("strips an assets/ prefix to the basename", () => {
    expect(parseWikiImageTarget("![[assets/photo.png]]")).toEqual({
      basename: "photo.png",
      alt: "photo.png",
    });
    expect(parseWikiImageTarget("assets/photo.webp")).toEqual({
      basename: "photo.webp",
      alt: "photo.webp",
    });
  });

  it("uses a non-numeric suffix as alt text", () => {
    expect(parseWikiImageTarget("![[photo.png|代替テキスト]]")).toEqual({
      basename: "photo.png",
      alt: "代替テキスト",
    });
  });

  it("treats a positive-integer suffix as an Obsidian width, not alt text", () => {
    expect(parseWikiImageTarget("![[photo.png|300]]")).toEqual({
      basename: "photo.png",
      alt: "photo.png",
    });
  });

  it("accepts image extensions case-insensitively", () => {
    expect(parseWikiImageTarget("![[PHOTO.PNG]]")).toEqual({
      basename: "PHOTO.PNG",
      alt: "PHOTO.PNG",
    });
    expect(parseWikiImageTarget("![[photo.Jpeg]]")?.basename).toBe("photo.Jpeg");
    expect(parseWikiImageTarget("![[photo.AVIF]]")?.basename).toBe("photo.AVIF");
  });

  it("rejects non-image and extensionless targets", () => {
    for (const target of [
      "![[movie.mp4]]",
      "![[note.md]]",
      "![[photo]]",
      "![[archive.zip]]",
      "![[photo.png.txt]]",
    ]) {
      expect(parseWikiImageTarget(target), target).toBeNull();
    }
  });

  it("rejects paths with slashes, traversal, or backslashes", () => {
    for (const target of [
      "![[../photo.png]]",
      "![[..\\photo.png]]",
      "![[folder/photo.png]]",
      "![[folder\\photo.png]]",
      "![[assets/sub/photo.png]]",
      "![[assets/../photo.png]]",
      "![[photo..png]]",
    ]) {
      expect(parseWikiImageTarget(target), target).toBeNull();
    }
  });

  it("rejects embeds containing a line break", () => {
    expect(parseWikiImageTarget("![[a\nb.webp]]")).toBeNull();
    expect(parseWikiImageTarget("a\nb.webp")).toBeNull();
    expect(parseWikiImageTarget("![[a\rb.webp]]")).toBeNull();
  });

  it("rejects empty and malformed embeds", () => {
    expect(parseWikiImageTarget("![[]]")).toBeNull();
    expect(parseWikiImageTarget("![[photo.png]")).toBeNull();
    expect(parseWikiImageTarget("![[.png]]")).toBeNull();
    expect(parseWikiImageTarget("")).toBeNull();
  });
});

describe("resolveEditorImageSources", () => {
  it("tries the authenticated API first for a draft basename, then the public URL", () => {
    expect(resolveEditorImageSources(DRAFT_BASENAME)).toEqual([DRAFT_API_URL, DRAFT_PUBLIC_URL]);
  });

  it("uses only the public URL for a non-draft basename", () => {
    const sources = resolveEditorImageSources("photo.png");
    expect(sources).toEqual([`${PUBLIC_ASSET_BASE_URL}photo.png`]);
    expect(sources.some((url) => url.startsWith("/api/assets"))).toBe(false);
  });

  it("percent-encodes basenames in both candidate URLs", () => {
    expect(resolveEditorImageSources("my photo.png")).toEqual([
      `${PUBLIC_ASSET_BASE_URL}my%20photo.png`,
    ]);
  });
});

describe("wikiImageBlocks rendering", () => {
  it("renders a draft basename through /api/assets", () => {
    const view = openEditor(`![[${DRAFT_BASENAME}]]`);

    const images = widgetImages(view);
    expect(images).toHaveLength(1);
    expect(images[0]?.getAttribute("src")).toBe(DRAFT_API_URL);
    expect(images[0]?.alt).toBe(DRAFT_BASENAME);
  });

  it("records the successful source and dimensions on load", () => {
    const view = openEditor(`![[${DRAFT_BASENAME}]]`);
    const img = widgetImages(view)[0] as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { value: 800, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 600, configurable: true });

    fireLoad(img);

    expect(resolvedSourceCache.get(DRAFT_BASENAME)).toBe(DRAFT_API_URL);
    expect(dimensionCache.get(DRAFT_API_URL)).toEqual({ w: 800, h: 600 });
  });

  it("falls back once to the public URL on error, shows a placeholder when exhausted, and does not retry on remount", () => {
    const view = openEditor(`![[${DRAFT_BASENAME}]]`);

    fireError(widgetImages(view)[0] as HTMLImageElement);

    const images = widgetImages(view);
    expect(images).toHaveLength(1);
    expect(images[0]?.getAttribute("src")).toBe(DRAFT_PUBLIC_URL);
    expect(images[0]?.referrerPolicy).toBe("no-referrer");

    // A second error exhausts the candidates: no third attempt is made.
    fireError(images[0] as HTMLImageElement);
    expect(widgetImages(view)).toHaveLength(0);
    expect(view.dom.querySelector(".cm-wiki-image-placeholder")?.textContent).toBe(
      `画像を読み込めません: ${DRAFT_BASENAME}`,
    );

    // A fresh mount over the same text (scrolled back into view) goes
    // straight to the placeholder instead of re-requesting /api/assets.
    const remounted = openEditor(`![[${DRAFT_BASENAME}]]`);
    expect(widgetImages(remounted)).toHaveLength(0);
    expect(remounted.dom.querySelector(".cm-wiki-image-placeholder")?.textContent).toBe(
      `画像を読み込めません: ${DRAFT_BASENAME}`,
    );
    expect(widgetWraps(remounted)).toHaveLength(1);
  });

  it("renders a non-draft basename directly from the public URL without /api/assets", () => {
    const view = openEditor("![[photo.png]]");

    const images = widgetImages(view);
    expect(images).toHaveLength(1);
    expect(images[0]?.getAttribute("src")).toBe(`${PUBLIC_ASSET_BASE_URL}photo.png`);
    expect(images[0]?.referrerPolicy).toBe("no-referrer");
  });

  it("uses the caption suffix as alt text", () => {
    const view = openEditor("![[photo.png|代替テキスト]]");

    expect(widgetImages(view)[0]?.alt).toBe("代替テキスト");
  });

  it("does not render inside inline code or fenced code blocks", () => {
    const view = openEditor(
      ["`![[inline.png]]`", "", "```", "![[code.png]]", "```", "", "![[visible.png]]"].join("\n"),
    );

    const images = widgetImages(view);
    expect(images).toHaveLength(1);
    expect(images[0]?.getAttribute("src")).toBe(`${PUBLIC_ASSET_BASE_URL}visible.png`);
  });

  it("ignores an embed split across lines", () => {
    const view = openEditor("![[a\nb.webp]]");

    expect(widgetImages(view)).toHaveLength(0);
    expect(widgetWraps(view)).toHaveLength(0);
  });

  it("hides and restores the widget when a fence is added to and removed from the preceding line", () => {
    const view = openEditor(`本文\n![[${DRAFT_BASENAME}]]\n後文`);
    expect(widgetImages(view)).toHaveLength(1);

    // The fence lands at the start of the preceding line, so the embed
    // line itself is untouched: only the boundary-marker check can
    // trigger the rescan that hides the widget.
    view.dispatch({ changes: { from: 0, to: 0, insert: "```" } });
    expect(widgetImages(view)).toHaveLength(0);

    view.dispatch({ changes: { from: 0, to: 3, insert: "" } });
    const images = widgetImages(view);
    expect(images).toHaveLength(1);
    expect(images[0]?.getAttribute("src")).toBe(DRAFT_API_URL);
    expect(view.state.doc.toString()).toBe(`本文\n![[${DRAFT_BASENAME}]]\n後文`);
  });

  it("does not render inside tables", () => {
    const view = openEditor("| 名前 |\n| --- |\n| ![[photo.png]] |");

    expect(widgetImages(view)).toHaveLength(0);
  });

  it("removes the widget as soon as the leading ! of the embed is deleted", () => {
    const view = openEditor(`![[${DRAFT_BASENAME}]]`);
    expect(widgetImages(view)).toHaveLength(1);

    // The widget sits at line.to, so deleting the `!` at position 0 does
    // not overlap it, and the post-change line keeps no `![[` either:
    // only checking the pre-change line drops the stale widget.
    view.dispatch({ changes: { from: 0, to: 1, insert: "" } });

    expect(view.state.doc.toString()).toBe(`[[${DRAFT_BASENAME}]]`);
    expect(widgetImages(view)).toHaveLength(0);
    expect(widgetWraps(view)).toHaveLength(0);
  });

  it("sets referrerPolicy before assigning a public src", () => {
    // Observe the policy at the moment `src` is assigned, not just after:
    // a policy set afterwards would already have missed the load.
    let owner: object | null = HTMLImageElement.prototype;
    let descriptor: PropertyDescriptor | undefined;
    while (owner && !descriptor) {
      descriptor = Object.getOwnPropertyDescriptor(owner, "src");
      if (!descriptor) {
        owner = Object.getPrototypeOf(owner);
      }
    }
    const originalSet = descriptor?.set;
    expect(originalSet).toBeTypeOf("function");

    const policiesAtAssignment: string[] = [];
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      configurable: true,
      enumerable: descriptor?.enumerable,
      get: descriptor?.get,
      set(this: HTMLImageElement, value: string) {
        policiesAtAssignment.push(this.referrerPolicy);
        originalSet?.call(this, value);
      },
    });

    try {
      const view = openEditor("![[photo.png]]");
      expect(widgetImages(view)).toHaveLength(1);
      expect(policiesAtAssignment).toContain("no-referrer");
    } finally {
      if (owner === HTMLImageElement.prototype && descriptor) {
        Object.defineProperty(HTMLImageElement.prototype, "src", descriptor);
      } else {
        Reflect.deleteProperty(HTMLImageElement.prototype, "src");
      }
    }
  });

  it("keeps the widget when unrelated text is typed", () => {
    const view = openEditor("本文\n![[photo.png]]\n後文");

    view.dispatch({ changes: { from: 0, to: 0, insert: "追記：" } });

    expect(view.state.doc.toString()).toBe("追記：本文\n![[photo.png]]\n後文");
    expect(widgetImages(view)).toHaveLength(1);
  });

  it("moves the caret to the source line on mousedown without changing the text", () => {
    const doc = "前文\n![[photo.png]]\n後文";
    const view = openEditor(doc);
    view.dispatch({ selection: EditorSelection.cursor(0) });
    const wrap = widgetWraps(view)[0] as HTMLElement;

    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    const img = widgetImages(view)[0] as HTMLImageElement;
    img.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    const line = view.state.doc.line(2);
    const head = view.state.selection.main.head;
    expect(head).toBeGreaterThanOrEqual(line.from);
    expect(head).toBeLessThanOrEqual(line.to);
    expect(view.state.doc.toString()).toBe(doc);
    expect(wrap).toBeTruthy();
  });
});

describe("image source lines", () => {
  function hiddenLines(view: EditorView): string[] {
    return [...view.dom.querySelectorAll(".cm-line.cm-image-source-hidden")].map(
      (line) => line.textContent ?? "",
    );
  }

  function placeCaret(view: EditorView, text: string) {
    // happy-dom re-enters CodeMirror's update when a focused view writes its
    // DOM selection, so focus is stated rather than moved.
    Object.defineProperty(view, "hasFocus", { get: () => true, configurable: true });
    view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf(text) } });
  }

  it.each([
    ["an Obsidian embed", "![[photo.png]]"],
    ["a Markdown image", "![写真](https://example.com/photo.png)"],
  ])(
    "hides %s's line while the caret is elsewhere and shows it under the caret",
    (_form, image) => {
      const view = openEditor(`本文\n\n${image}\n\nあと\n`);

      placeCaret(view, "あと");
      expect(hiddenLines(view)).toEqual([image]);

      placeCaret(view, image);
      expect(hiddenLines(view)).toEqual([]);
    },
  );

  it("keeps lines where the image shares the line or renders no image", () => {
    const view = openEditor(
      "前 ![[photo.png]] 後\n\n![[note.md]]\n\n`![[photo.png]]`\n\n- ![[photo.png]]\n\nあと\n",
    );

    placeCaret(view, "あと");

    expect(hiddenLines(view)).toEqual([]);
  });

  it("hides the line under the caret too while the editor is unfocused", () => {
    const view = openEditor("![[photo.png]]\n\nあと\n");

    view.dispatch({ selection: { anchor: 0 } });

    expect(view.hasFocus).toBe(false);
    expect(hiddenLines(view)).toEqual(["![[photo.png]]"]);
  });

  it.each([
    ["ArrowUp", "![[photo.png]]\nあと", "あと", 0],
    ["ArrowDown", "まえ\n![[photo.png]]", "まえ", 1],
  ])("stops %s on a hidden image line at the document's edge", (key, doc, from, line) => {
    const view = openEditor(doc);
    placeCaret(view, from);

    runScopeHandlers(view, new KeyboardEvent("keydown", { key }), "editor");

    const head = view.state.selection.main.head;
    expect(head).toBe(view.state.doc.line(line + 1).to);
    expect(hiddenLines(view)).toEqual([]);
  });

  it("hides the line under the caret as soon as the editor turns read-only", () => {
    const readOnly = new Compartment();
    const view = new EditorView({
      state: EditorState.create({
        doc: "![[photo.png]]\n\nあと\n",
        extensions: [
          markdown({ base: markdownLanguage }),
          wikiImageBlocks(),
          readOnly.of(EditorState.readOnly.of(false)),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    placeCaret(view, "![[photo.png]]");
    expect(hiddenLines(view)).toEqual([]);

    view.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(true)) });

    expect(hiddenLines(view)).toEqual(["![[photo.png]]"]);
  });
});
