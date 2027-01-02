// @vitest-environment happy-dom
import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  HEADING_MARKER,
  hardBreakKeymap,
  insertImageReference,
  insertLink,
  LIST_MARKER,
  toggleLinePrefix,
  wrapSelection,
} from "@/lib/markdown-commands";

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) {
    view.destroy();
  }
});

function openEditor(textWithCursor: string) {
  const anchor = textWithCursor.indexOf("|");
  const head = textWithCursor.indexOf("|", anchor + 1);
  const doc = textWithCursor.replaceAll("|", "");
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection:
        head === -1 ? EditorSelection.cursor(anchor) : EditorSelection.range(anchor, head - 1),
      extensions: [markdown(), hardBreakKeymap, EditorState.allowMultipleSelections.of(true)],
    }),
    parent: document.body,
  });
  ensureSyntaxTree(view.state, view.state.doc.length, 1000);
  views.push(view);
  return view;
}

function pressShiftEnter(view: EditorView): boolean {
  const event = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true });
  return runScopeHandlers(view, event, "editor");
}

function textWithCursor(view: EditorView): string {
  const doc = view.state.doc.toString();
  const head = view.state.selection.main.head;
  return `${doc.slice(0, head)}|${doc.slice(head)}`;
}

describe("Shift+Enter", () => {
  it("ends the line with two spaces so it renders as a line break", () => {
    const view = openEditor("一行目|二行目");

    expect(pressShiftEnter(view)).toBe(true);
    expect(textWithCursor(view)).toBe("一行目  \n|二行目");
  });

  it("does not continue a list the way Enter does", () => {
    const view = openEditor("- 項目|");

    pressShiftEnter(view);
    expect(view.state.doc.toString()).toBe("- 項目  \n");
  });

  it("works right after inline code, which the cursor has already left", () => {
    const view = openEditor("`code`|続き");

    expect(pressShiftEnter(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("`code`  \n続き");
  });

  it("does nothing when any of several cursors is in code", () => {
    const view = openEditor("|本文\n```\nconst a = 1;\n```");
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(2), EditorSelection.cursor(10)]),
    });

    expect(pressShiftEnter(view)).toBe(false);
    expect(view.state.doc.toString()).toBe("本文\n```\nconst a = 1;\n```");
  });

  it("leaves code blocks alone, where trailing spaces are literal", () => {
    const view = openEditor("```js\nconst a = 1;|\n```");

    expect(pressShiftEnter(view)).toBe(false);
    expect(view.state.doc.toString()).toBe("```js\nconst a = 1;\n```");
  });
});

describe("toolbar commands", () => {
  it("turns lines into a heading, changes a heading's level, and toggles it off", () => {
    const view = openEditor("|概要|");

    toggleLinePrefix(view, "## ", HEADING_MARKER);
    expect(view.state.doc.toString()).toBe("## 概要");

    toggleLinePrefix(view, "## ", HEADING_MARKER);
    expect(view.state.doc.toString()).toBe("概要");

    const sub = openEditor("### 詳細|");
    toggleLinePrefix(sub, "## ", HEADING_MARKER);
    expect(sub.state.doc.toString()).toBe("## 詳細");
  });

  it("leaves the cursor after the new marker, ready to type the item", () => {
    const view = openEditor("|");

    toggleLinePrefix(view, "- [ ] ", LIST_MARKER);
    expect(textWithCursor(view)).toBe("- [ ] |");

    const heading = openEditor("|概要");
    toggleLinePrefix(heading, "## ", HEADING_MARKER);
    expect(textWithCursor(heading)).toBe("## |概要");
  });

  it("makes every selected line a list item, and a list item a task", () => {
    const view = openEditor("|一つ目\n二つ目|");

    toggleLinePrefix(view, "- ", LIST_MARKER);
    expect(view.state.doc.toString()).toBe("- 一つ目\n- 二つ目");

    toggleLinePrefix(view, "- [ ] ", LIST_MARKER);
    expect(view.state.doc.toString()).toBe("- [ ] 一つ目\n- [ ] 二つ目");
  });

  it("bolds the selection, or leaves the cursor between the marks", () => {
    const selected = openEditor("とても|大事|な話");
    wrapSelection(selected, "**");
    expect(selected.state.doc.toString()).toBe("とても**大事**な話");

    const empty = openEditor("文|");
    wrapSelection(empty, "**");
    expect(textWithCursor(empty)).toBe("文**|**");
  });

  it("makes the selection a link's text and waits for the URL", () => {
    const view = openEditor("|公式サイト|");

    insertLink(view);
    expect(textWithCursor(view)).toBe("[公式サイト](|)");
  });
  it("keeps list items at their nesting level", () => {
    const view = openEditor("- 親\n  - |子|");

    toggleLinePrefix(view, "- [ ] ", LIST_MARKER);
    expect(view.state.doc.toString()).toBe("- 親\n  - [ ] 子");
  });

  it("returns false when a transaction filter prevents inserting an image reference", () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "本文",
        extensions: [
          markdown(),
          EditorState.transactionFilter.of((tr) => (tr.docChanged ? [] : tr)),
        ],
      }),
      parent: document.body,
    });
    views.push(view);

    expect(insertImageReference(view, 2, "assets/blocked.webp")).toBe(false);
    expect(view.state.doc.toString()).toBe("本文");
  });
});
