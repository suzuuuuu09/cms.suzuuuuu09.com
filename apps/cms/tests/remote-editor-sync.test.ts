// @vitest-environment happy-dom
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { useRemoteEditorSync } from "@/lib/remote-editor-sync";
import { wait, waitFor } from "./test-utils";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type RemoteEditorSync = ReturnType<typeof useRemoteEditorSync>;
type Change = { from: number; to: number; insert: string };

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function renderSync(): RemoteEditorSync {
  let sync: RemoteEditorSync | undefined;
  function Host() {
    sync = useRemoteEditorSync();
    return null;
  }

  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Host)));
  cleanups.push(() => act(() => root.unmount()));

  if (!sync) {
    throw new Error("The hook did not render.");
  }
  return sync;
}

function mountView(sync: RemoteEditorSync, doc: string) {
  const changes: Change[] = [];
  const view = new EditorView({
    doc,
    parent: document.body,
    extensions: [
      sync.remoteSyncExtension,
      EditorView.updateListener.of((update) => {
        update.changes.iterChanges((from, to, _fromB, _toB, inserted) => {
          changes.push({ from, to, insert: inserted.toString() });
        });
      }),
    ],
  });
  cleanups.push(() => view.destroy());

  return { view, changes, text: () => view.state.doc.toString() };
}

function setComposing(view: EditorView, composing: boolean) {
  Object.defineProperty(view, "composing", { configurable: true, get: () => composing });
}

describe("applying a remote body to the open editor", () => {
  const cases: Record<string, { before: string; after: string; change: Change }> = {
    "text replaced in the middle": {
      before: "前\n古い\n後",
      after: "前\n新しい\n後",
      change: { from: 2, to: 3, insert: "新し" },
    },
    "text appended": { before: "abc", after: "abcd", change: { from: 3, to: 3, insert: "d" } },
    "text prepended": { before: "bcd", after: "abcd", change: { from: 0, to: 0, insert: "a" } },
    "a repeated character removed": {
      before: "aaa",
      after: "aa",
      change: { from: 2, to: 3, insert: "" },
    },
    "a repeated character added": {
      before: "aa",
      after: "aaa",
      change: { from: 2, to: 2, insert: "a" },
    },
    "a full-width letter after a full-width letter": {
      before: "ｘａ",
      after: "ｘｂ",
      change: { from: 1, to: 2, insert: "ｂ" },
    },
    "a full-width letter before a full-width letter": {
      before: "ａｘ",
      after: "ｂｘ",
      change: { from: 0, to: 1, insert: "ｂ" },
    },
    "a letter after an unchanged emoji": {
      before: "😀a",
      after: "😀b",
      change: { from: 2, to: 3, insert: "b" },
    },
    "a letter before an unchanged emoji": {
      before: "a😀",
      after: "b😀",
      change: { from: 0, to: 1, insert: "b" },
    },
    "all text removed": { before: "本文", after: "", change: { from: 0, to: 2, insert: "" } },
    "text added to an empty body": {
      before: "",
      after: "本文",
      change: { from: 0, to: 0, insert: "本文" },
    },
  };

  for (const [name, { before, after, change }] of Object.entries(cases)) {
    it(`rewrites only the changed part: ${name}`, () => {
      const sync = renderSync();
      const { changes, text } = mountView(sync, before);

      sync.applyRemoteBody(after);

      expect(text()).toBe(after);
      expect(changes).toEqual([change]);
    });
  }

  const pairsSharingBoundarySurrogate: Array<[half: string, before: string, after: string]> = [
    ["U+D800", "\u{10000}", "\u{10001}"],
    ["U+DBFF", "\u{10fffc}", "\u{10fffd}"],
    ["U+DC00", "\u{10000}", "\u{10400}"],
    ["U+DFFF", "\u{103ff}", "\u{107ff}"],
  ];

  for (const [half, before, after] of pairsSharingBoundarySurrogate) {
    it(`replaces the whole character when two characters share ${half}`, () => {
      const sync = renderSync();
      const { changes, text } = mountView(sync, `前${before}後`);

      sync.applyRemoteBody(`前${after}後`);

      expect(text()).toBe(`前${after}後`);
      expect(changes).toEqual([{ from: 1, to: 3, insert: after }]);
    });
  }

  it("marks a remote change as remote only while it is applied, so typing still counts as an edit", () => {
    const sync = renderSync();
    const marks: boolean[] = [];
    const view = new EditorView({
      doc: "本文",
      extensions: [
        sync.remoteSyncExtension,
        EditorView.updateListener.of(() => marks.push(sync.applyingRemoteRef.current)),
      ],
    });
    cleanups.push(() => view.destroy());

    sync.applyRemoteBody("リモートの本文");
    view.dispatch({ changes: { from: 0, insert: "入力" } });

    expect(marks).toEqual([true, false]);
  });

  it("keeps the cursor on the text it was in when text before it changes", () => {
    const sync = renderSync();
    const { view } = mountView(sync, "最初の行\n編集中の行");
    view.dispatch({ selection: { anchor: "最初の行\n編集中".length } });

    sync.applyRemoteBody("別の端末が書き足した最初の行\n編集中の行");

    expect(view.state.selection.main.head).toBe("別の端末が書き足した最初の行\n編集中".length);
  });
});

describe("remote work during IME composition", () => {
  it("runs everything that waited, once and in order, when the composition ends", async () => {
    const sync = renderSync();
    const { view, text } = mountView(sync, "本文");
    const ran: string[] = [];
    setComposing(view, true);

    sync.runWhenNotComposing(() => ran.push("first"));
    sync.applyRemoteBody("リモートの本文");
    sync.runWhenNotComposing(() => ran.push(text()));
    await wait(0);
    expect(ran).toEqual([]);
    expect(text()).toBe("本文");

    setComposing(view, false);
    await waitFor(() => ran.length > 1, "running what waited");
    expect(ran).toEqual(["first", "リモートの本文"]);
  });

  it("stops at a task that starts another composition and resumes after it", async () => {
    const sync = renderSync();
    const { view } = mountView(sync, "本文");
    const ran: string[] = [];
    setComposing(view, true);
    sync.runWhenNotComposing(() => {
      ran.push("first");
      setComposing(view, true);
    });
    sync.runWhenNotComposing(() => ran.push("second"));

    setComposing(view, false);
    await waitFor(() => ran.length > 0, "running the first task");
    expect(ran).toEqual(["first"]);

    setComposing(view, false);
    await waitFor(() => ran.length > 1, "running the second task");
    expect(ran).toEqual(["first", "second"]);
  });

  it("keeps the text the composition was committed with", async () => {
    const sync = renderSync();
    const { view, text } = mountView(sync, "一行目\n下書き");
    const line = view.contentDOM.querySelectorAll(".cm-line")[1]?.firstChild as Text;
    view.contentDOM.dispatchEvent(new Event("compositionstart"));
    line.data = "下書きあ";
    await waitFor(() => view.composing, "composing");
    sync.runWhenNotComposing(() => sync.applyRemoteBody(text().replace("一行目", "別の端末")));

    line.data = "下書き亜";
    view.contentDOM.dispatchEvent(new Event("compositionend"));
    await waitFor(() => text().includes("別の端末"), "applying the remote body");

    expect(text()).toBe("別の端末\n下書き亜");
  });

  it("catches up on the next edit without waiting for the next check", async () => {
    const sync = renderSync();
    const { view, text } = mountView(sync, "本文");
    setComposing(view, true);
    sync.applyRemoteBody("リモートの本文");

    view.dispatch({ selection: { anchor: 1 } });
    await wait(0);
    expect(text()).toBe("本文");

    setComposing(view, false);
    view.dispatch({ selection: { anchor: 0 } });
    await wait(0);
    expect(text()).toBe("リモートの本文");
  });
});

describe("remote work around mounting and unmounting", () => {
  it("applies a body that arrived before the editor was mounted", async () => {
    const sync = renderSync();
    sync.applyRemoteBody("リモートの本文");

    const { text } = mountView(sync, "本文");
    await wait(0);

    expect(text()).toBe("リモートの本文");
  });

  it("holds a body that arrived after the editor closed for the next editor", async () => {
    const sync = renderSync();
    const closed = mountView(sync, "本文");
    closed.view.destroy();

    sync.applyRemoteBody("リモートの本文");
    const reopened = mountView(sync, "本文");
    await wait(0);

    expect(closed.text()).toBe("本文");
    expect(reopened.text()).toBe("リモートの本文");
  });

  it("keeps updating the new editor when the one it replaced is closed afterwards", () => {
    const sync = renderSync();
    const replaced = mountView(sync, "本文");
    const current = mountView(sync, "本文");
    replaced.view.destroy();

    sync.applyRemoteBody("リモートの本文");

    expect(current.text()).toBe("リモートの本文");
  });
});
