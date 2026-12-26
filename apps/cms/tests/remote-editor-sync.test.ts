// @vitest-environment happy-dom
import { history, undo } from "@codemirror/commands";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { useRemoteEditorSync } from "@/lib/remote-editor-sync";
import { typeText } from "./type-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
let sync: ReturnType<typeof useRemoteEditorSync>;

beforeEach(async () => {
  const root = createRoot(document.createElement("div"));
  const Probe = () => {
    sync = useRemoteEditorSync();
    return null;
  };
  await act(async () => root.render(createElement(Probe)));
  cleanups.push(() => act(() => root.unmount()));
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function openEditor(doc: string, caret = 0, extension: Extension = []) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: caret },
      extensions: [history(), sync.remoteSyncExtension, extension],
    }),
    parent: document.body,
  });
  cleanups.push(() => view.destroy());

  return view;
}

const textOf = (view: EditorView) => view.state.doc.toString();

function setComposing(view: EditorView, composing: boolean) {
  Object.defineProperty(view, "composing", { configurable: true, get: () => composing });
}

const flushMicrotasks = () => Promise.resolve();

describe("a remote body lands in the open editor", () => {
  it.each([
    ["text inserted in the middle", "始まり終わり", "始まり、途中、終わり"],
    ["text removed from the middle", "始まり、途中、終わり", "始まり終わり"],
    ["a repeated character added", "ああ", "あああ"],
    ["a repeated character removed", "あああ", "ああ"],
    ["everything removed", "本文", ""],
    ["text added to an empty body", "", "本文"],
    ["an emoji inserted before one like it", "😀", "😁😀"],
    ["an emoji inserted after one like it", "😀", "😀😁"],
  ])("%s", (_name, before, after) => {
    const view = openEditor(before);

    sync.applyRemoteBody(after);

    expect(textOf(view)).toBe(after);
  });

  it.each([
    ["the end of the line above changes", "一行目\n二|行目", "一行目に追記\n二|行目"],
    ["the start of the line below changes", "一|行目\n二行目", "一|行目\n次の二行目"],
    ["the character before the caret changes", "今日は晴|です", "今日は雨|です"],
    ["the character after the caret changes", "今日は|晴です", "今日は|雨です"],
    ["the character before a full-width mark changes", "晴れ|！", "晴る|！"],
    ["the ASCII character before the caret changes", "ab|cd", "ax|cd"],
    ["the ASCII character after the caret changes", "ab|cd", "ab|xd"],
  ])(
    "keeps the caret, where typing goes next, beside the same text when %s",
    (_name, before, after) => {
      const view = openEditor(before.replace("|", ""), before.indexOf("|"));

      sync.applyRemoteBody(after.replace("|", ""));

      expect(textOf(view)).toBe(after.replace("|", ""));
      expect(view.state.selection.main.head).toBe(after.indexOf("|"));
    },
  );

  it("is told apart from typing before and after it, so only typing is saved as an edit", () => {
    const changes: Array<[text: string, isRemote: boolean]> = [];
    const view = openEditor(
      "",
      0,
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          changes.push([update.state.doc.toString(), sync.applyingRemoteRef.current]);
        }
      }),
    );

    typeText(view, "あ");
    sync.applyRemoteBody("別端末");
    typeText(view, "い");

    expect(changes).toEqual([
      ["あ", false],
      ["別端末", true],
      [expect.stringContaining("い"), false],
    ]);
  });
});

describe("undo after a remote change leaves no half of a surrogate pair in the body", () => {
  it.each([
    ["sharing the first half", "😀", "😁"],
    ["sharing the lowest first half", "\u{10000}", "\u{10001}"],
    ["sharing the highest first half", "\u{10FC00}", "\u{10FC01}"],
    ["sharing the second half", "\u{1F600}", "\u{1FA00}"],
    ["sharing the lowest second half", "\u{10000}", "\u{10400}"],
    ["sharing the highest second half", "\u{103FF}", "\u{107FF}"],
  ])("when the typed character is replaced by one %s", (_name, typed, replacement) => {
    const view = openEditor("前後", 1);
    typeText(view, typed);

    sync.applyRemoteBody(`前${replacement}後`);
    expect(textOf(view)).toBe(`前${replacement}後`);
    undo(view);

    expect(textOf(view)).toBe(`前${replacement}後`);
  });

  it("when the text right after the typed emoji is replaced", () => {
    const view = openEditor("前後", 1);
    typeText(view, "😀");

    sync.applyRemoteBody("前😀新");
    undo(view);

    expect(textOf(view)).toBe("前新");
  });
});

describe("remote work waits until it can reach the editor", () => {
  it("runs every waiting task in order when a composition ends without its event", async () => {
    const view = openEditor("元の本文");
    setComposing(view, true);
    const seenBetween: string[] = [];
    sync.applyRemoteBody("一つ目の更新");
    sync.runWhenNotComposing(() => seenBetween.push(textOf(view)));
    sync.applyRemoteBody("二つ目の更新");
    view.dispatch({ selection: { anchor: 1 } });
    await flushMicrotasks();
    expect(textOf(view)).toBe("元の本文");

    setComposing(view, false);
    view.dispatch({ selection: { anchor: 0 } });
    await flushMicrotasks();

    expect(seenBetween).toEqual(["一つ目の更新"]);
    expect(textOf(view)).toBe("二つ目の更新");
  });

  it("applies a body that arrived before the editor opened", async () => {
    sync.applyRemoteBody("先に届いた本文");

    const view = openEditor("元の本文");
    await flushMicrotasks();

    expect(textOf(view)).toBe("先に届いた本文");
  });

  it("applies a body that arrived while the editor was closed once the same article reopens", async () => {
    openEditor("元の本文").destroy();
    sync.applyRemoteBody("閉じている間の本文");

    const reopened = openEditor("元の本文");
    await flushMicrotasks();

    expect(textOf(reopened)).toBe("閉じている間の本文");
  });

  it("keeps reaching the new editor when the old one closes after it opened", () => {
    const old = openEditor("元の本文");
    const current = openEditor("元の本文");
    old.destroy();

    sync.applyRemoteBody("届いた本文");

    expect(textOf(current)).toBe("届いた本文");
  });
});
