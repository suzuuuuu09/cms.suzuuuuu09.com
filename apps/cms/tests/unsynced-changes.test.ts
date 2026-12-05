// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import type { AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { ArticleEditor, LOCAL_SAVE_DELAY_MS } from "@/components/article-editor";
import {
  listUnsyncedArticleIds,
  loadUnsyncedChange,
  type RemoteArticle,
  recordEdit,
  resumeArticle,
} from "@/lib/unsynced-changes";
import { typeText } from "./type-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const remote: RemoteArticle = {
  body: "# 見出し\n\n本文\n",
  frontmatterRaw: "title: 見出し\n",
  revision: "rev-1",
};

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// IndexedDB requests settle on later macrotasks, so the editor is polled
// instead of being expected right after the first render.
async function openEditor(articleId: string, remoteArticle: RemoteArticle = remote) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const handleRef = { current: null as AtomicCodeMirrorEditorHandle | null };

  await act(async () => {
    root.render(
      createElement(ArticleEditor, {
        articleId,
        articleType: "blog",
        remote: remoteArticle,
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

  let closed = false;
  const close = async () => {
    if (closed) {
      return;
    }
    closed = true;
    await act(async () => root.unmount());
    host.remove();
    // Let the save started by the unmount flush reach IndexedDB.
    await wait(50);
  };
  cleanups.push(() => void close());

  return { handle, view, host, close };
}

async function typeAtEnd(view: EditorView, text: string) {
  await act(async () => {
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    typeText(view, text);
  });
}

describe("resuming unsynced changes", () => {
  it("shows the remote body when the device has nothing for the article", async () => {
    const { handle } = await openEditor("blog/untouched.md");

    expect(handle.getMarkdown()).toBe(remote.body);
    expect(await loadUnsyncedChange("blog/untouched.md")).toBeUndefined();
  });

  it("reopens with the typed text after the device save delay", async () => {
    const first = await openEditor("blog/resume.md");
    await typeAtEnd(first.view, "追記");
    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));
    // Checked before closing, because closing saves on its own and would hide a
    // broken save timer.
    expect((await loadUnsyncedChange("blog/resume.md"))?.body).toBe(`${remote.body}追記`);
    await first.close();

    const second = await openEditor("blog/resume.md");

    expect(second.handle.getMarkdown()).toBe(`${remote.body}追記`);
    expect(second.host.textContent).toContain("未同期の変更あり");
  });

  it("keeps text typed just before the page is hidden", async () => {
    const first = await openEditor("blog/hidden.md");
    await typeAtEnd(first.view, "直前");
    window.dispatchEvent(new Event("pagehide"));
    await wait(50);

    expect((await loadUnsyncedChange("blog/hidden.md"))?.body).toBe(`${remote.body}直前`);
  });

  it("drops the record once the text matches the remote again", async () => {
    const first = await openEditor("blog/revert.md");
    await typeAtEnd(first.view, "x");
    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));
    expect(await listUnsyncedArticleIds()).toContain("blog/revert.md");

    await act(async () => {
      const end = first.view.state.doc.length;
      first.view.dispatch({ changes: { from: end - 1, to: end, insert: "" } });
    });
    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));

    expect(await listUnsyncedArticleIds()).not.toContain("blog/revert.md");
  });

  it("keeps the device text and warns when the remote moved on", async () => {
    const first = await openEditor("blog/moved.md");
    await typeAtEnd(first.view, "端末");
    await first.close();

    const second = await openEditor("blog/moved.md", {
      body: "別端末の本文\n",
      frontmatterRaw: remote.frontmatterRaw,
      revision: "rev-2",
    });

    expect(second.handle.getMarkdown()).toBe(`${remote.body}端末`);
    expect(second.host.querySelector('[role="alert"]')?.textContent).toContain(
      "リモートが更新されています",
    );
  });
});

describe("resumeArticle", () => {
  it("keeps the revision the edit started from as the merge base", () => {
    const resumed = resumeArticle(
      { body: "new", frontmatterRaw: "title: new\n", revision: "rev-2" },
      {
        articleId: "a.md",
        body: "mine",
        frontmatterRaw: "title: mine\n",
        baseRevision: "rev-1",
        updatedAt: "",
      },
    );

    expect(resumed).toEqual({
      body: "mine",
      frontmatterRaw: "title: mine\n",
      baseRevision: "rev-1",
      hasUnsyncedChange: true,
      remoteChangedSinceEdit: true,
    });
  });
});

describe("frontmatter edits on the device", () => {
  it("keeps an edit that changed only the frontmatter", async () => {
    const edited = { body: remote.body, frontmatterRaw: "title: 変更\n" };

    await recordEdit("blog/fm-only.md", edited, remote, remote.revision);

    expect(await loadUnsyncedChange("blog/fm-only.md")).toMatchObject(edited);
  });

  it("drops the record once body and frontmatter both match the remote", async () => {
    await recordEdit(
      "blog/fm-back.md",
      { body: remote.body, frontmatterRaw: "x: 1\n" },
      remote,
      "r",
    );

    await recordEdit("blog/fm-back.md", remote, remote, "r");

    expect(await loadUnsyncedChange("blog/fm-back.md")).toBeUndefined();
  });

  it("resumes a record saved before frontmatter was kept with the remote frontmatter", () => {
    const resumed = resumeArticle(remote, {
      articleId: "blog/old.md",
      body: "古い端末の本文",
      baseRevision: "rev-1",
      updatedAt: "",
    });

    expect(resumed).toMatchObject({
      body: "古い端末の本文",
      frontmatterRaw: remote.frontmatterRaw,
    });
  });
});
