// @vitest-environment happy-dom
import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { type Extension, EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  type ImageInsertTracker,
  imageInsertTrackerExtension,
  imagePasteDropExtension,
  insertImageReference,
} from "@/lib/markdown-commands";

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) {
    view.destroy();
  }
});

function openEditor(textWithCursor: string, extensions: Extension[] = []) {
  const anchor = textWithCursor.indexOf("|");
  const doc = textWithCursor.replaceAll("|", "");
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.cursor(anchor),
      extensions: [markdown(), ...extensions, EditorState.allowMultipleSelections.of(true)],
    }),
    parent: document.body,
  });
  ensureSyntaxTree(view.state, view.state.doc.length, 1000);
  views.push(view);
  return view;
}

function pasteEvent(files: File[]): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { files, getData: () => "", setData: () => {}, types: [] },
  });
  return event;
}

describe("insertImageReference (ADR-070)", () => {
  it("inserts ![[basename]] of the returned key at the given position", () => {
    const view = openEditor("前|後");

    expect(insertImageReference(view, 1, "assets/my-article-1795748400000.webp")).toBe(true);
    expect(view.state.doc.toString()).toBe("前![[my-article-1795748400000.webp]]後");
    expect(view.state.selection.main.head).toBe("前![[my-article-1795748400000.webp]]".length);
  });

  it("leaves a cursor before the insert point where it is", () => {
    const view = openEditor("本|文です");

    expect(insertImageReference(view, 3, "assets/a-1.webp")).toBe(true);
    expect(view.state.doc.toString()).toBe("本文で![[a-1.webp]]す");
    expect(view.state.selection.main.head).toBe(1);
  });

  it("keeps a cursor after the insert point at its mapped position", () => {
    // Cursor after で; the reference inserted at 1 pushes it 13 chars right.
    const view = openEditor("本文で|す");

    expect(insertImageReference(view, 1, "assets/a-1.webp")).toBe(true);
    expect(view.state.doc.toString()).toBe("本![[a-1.webp]]文です");
    expect(view.state.selection.main.head).toBe(3 + "![[a-1.webp]]".length);
  });

  it("inserts nothing inside a code block", () => {
    const view = openEditor("```\nconst a = 1;|\n```");

    expect(insertImageReference(view, view.state.selection.main.head, "assets/a-1.webp")).toBe(
      false,
    );
    expect(view.state.doc.toString()).toBe("```\nconst a = 1;\n```");
  });

  it("lands at the mapped position after unrelated typing during the upload", () => {
    const tracker: ImageInsertTracker = { pos: 2 };
    const view = openEditor("本文|です", [imageInsertTrackerExtension(() => [tracker])]);

    // The user types before the insert point while the upload runs.
    view.dispatch({
      changes: { from: 0, to: 0, insert: "追記：" },
      selection: { anchor: 3 },
    });
    expect(tracker.pos).toBe(5);

    expect(insertImageReference(view, tracker.pos as number, "assets/a-1.webp")).toBe(true);
    expect(view.state.doc.toString()).toBe("追記：本文![[a-1.webp]]です");
  });
});

describe("image paste handling", () => {
  it("hands only the image files to the upload flow and swallows the paste", () => {
    const onImageFiles = vi.fn();
    const view = openEditor("本文|", [imagePasteDropExtension(onImageFiles)]);
    const png = new File(["png"], "a.png", { type: "image/png" });
    const text = new File(["memo"], "memo.txt", { type: "text/plain" });
    const event = pasteEvent([png, text]);

    view.contentDOM.dispatchEvent(event);

    expect(onImageFiles).toHaveBeenCalledTimes(1);
    expect(onImageFiles).toHaveBeenCalledWith([png], 2);
    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("本文");
  });

  it("leaves a text-only paste to the editor's default behaviour", () => {
    const onImageFiles = vi.fn();
    const view = openEditor("本文|", [imagePasteDropExtension(onImageFiles)]);
    const event = pasteEvent([new File(["memo"], "memo.txt", { type: "text/plain" })]);

    view.contentDOM.dispatchEvent(event);

    // CodeMirror's own paste handling still runs (and preventDefaults);
    // the upload flow simply does not take part.
    expect(onImageFiles).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("本文");
  });

  it("hands dropped image files to the upload flow at the drop position fallback", () => {
    const onImageFiles = vi.fn();
    const view = openEditor("本文|です", [imagePasteDropExtension(onImageFiles)]);
    const png = new File(["png"], "a.png", { type: "image/png" });
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [png] } });
    Object.defineProperties(event, {
      clientX: { value: 0 },
      clientY: { value: 0 },
    });

    view.contentDOM.dispatchEvent(event);

    expect(onImageFiles).toHaveBeenCalledTimes(1);
    expect(onImageFiles.mock.calls[0]?.[0]).toEqual([png]);
    expect(event.defaultPrevented).toBe(true);
  });
});
