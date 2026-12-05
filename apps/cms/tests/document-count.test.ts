// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import type { AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { ArticleEditor } from "@/components/article-editor";
import { typeText } from "./type-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => Promise<void>> = [];
// Each test opens its own article so that an edit saved on the device by one
// test is not resumed by the next.
let openedCount = 0;

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

async function openEditor(body: string) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const handleRef = { current: null as AtomicCodeMirrorEditorHandle | null };

  await act(async () => {
    root.render(
      createElement(ArticleEditor, {
        articleId: `blog/count-${(openedCount += 1)}.md`,
        articleType: "blog",
        remote: { body, frontmatterRaw: "", revision: "rev-1" },
        editorHandleRef: handleRef,
      }),
    );
  });
  // IndexedDB settles on later macrotasks, so wait for the editor to mount.
  for (let attempt = 0; attempt < 50 && !handleRef.current; attempt += 1) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }

  const contentDom = handleRef.current?.getContentDOM();
  const view = contentDom ? EditorView.findFromDOM(contentDom) : null;
  if (!view) {
    throw new Error("editor did not mount");
  }

  cleanups.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  const shown = () => host.querySelector('[aria-label="文字数と単語数"]')?.textContent;
  return { view, shown };
}

describe("character and word count in the editor", () => {
  it("shows the count of the opened body", async () => {
    const { shown } = await openEditor("日本語の文章です。");

    expect(shown()).toBe("9 文字 8 語");
  });

  it("follows typing", async () => {
    const { view, shown } = await openEditor("本文");

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, " CMS");
    });

    expect(shown()).toBe("6 文字 3 語");
  });

  it("shows the selection next to the whole while a range is selected", async () => {
    const { view, shown } = await openEditor("日本語 English");

    await act(async () => view.dispatch({ selection: { anchor: 0, head: 3 } }));
    expect(shown()).toBe("選択 3 文字 3 語 / 11 文字 4 語");

    await act(async () => view.dispatch({ selection: { anchor: 0 } }));
    expect(shown()).toBe("11 文字 4 語");
  });
});
