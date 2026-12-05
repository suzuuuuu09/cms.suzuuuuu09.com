// @vitest-environment happy-dom
import type { AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ArticleEditor, LOCAL_SAVE_DELAY_MS } from "@/components/article-editor";
import type { UnsyncedChange } from "@/lib/unsynced-changes";
import { typeText } from "./type-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Real IndexedDB cannot be made to fail on demand, so the storage layer is
// replaced to reproduce private windows (read rejected) and full quota (write rejected).
const storage = vi.hoisted(() => ({
  readFails: false,
  writeFails: false,
  written: [] as UnsyncedChange[],
}));

vi.mock("idb-keyval", () => ({
  createStore: () => ({}),
  get: async () => {
    if (storage.readFails) {
      throw new Error("IndexedDB is blocked");
    }
    return undefined;
  },
  set: async (_key: string, value: UnsyncedChange) => {
    if (storage.writeFails) {
      throw new Error("QuotaExceededError");
    }
    storage.written.push(value);
  },
  del: async () => {},
  keys: async () => [],
}));

const remote = { body: "本文\n", frontmatterRaw: "title: a\n", revision: "rev-1" };

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  storage.readFails = false;
  storage.writeFails = false;
  storage.written = [];
});

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openEditor() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const handleRef = { current: null as AtomicCodeMirrorEditorHandle | null };

  await act(async () => {
    root.render(
      createElement(ArticleEditor, {
        articleId: "blog/a.md",
        articleType: "blog",
        remote,
        editorHandleRef: handleRef,
      }),
    );
  });
  for (let attempt = 0; attempt < 50 && !handleRef.current; attempt += 1) {
    await act(() => wait(10));
  }

  const handle = handleRef.current;
  const contentDom = handle?.getContentDOM();
  const view = contentDom ? EditorView.findFromDOM(contentDom) : null;
  if (!handle || !view) {
    throw new Error("editor did not mount");
  }

  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { handle, view, host };
}

function alertText(host: HTMLElement) {
  return [...host.querySelectorAll('[role="alert"]')].map((node) => node.textContent).join("\n");
}

describe("when device storage fails", () => {
  it("opens the remote body and says the device copy could not be read", async () => {
    storage.readFails = true;

    const { handle, host } = await openEditor();

    expect(handle.getMarkdown()).toBe(remote.body);
    expect(alertText(host)).toContain("端末の保存領域を読み込めません");
  });

  it("warns about a failed save and saves the same text on the next attempt", async () => {
    storage.writeFails = true;
    const { view, host } = await openEditor();

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "追記");
    });
    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));

    expect(alertText(host)).toContain("端末に保存できませんでした");
    expect(storage.written).toEqual([]);

    storage.writeFails = false;
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
      await wait(20);
    });

    expect(storage.written.at(-1)?.body).toBe(`${remote.body}追記`);
    expect(alertText(host)).not.toContain("端末に保存できませんでした");
  });
});
