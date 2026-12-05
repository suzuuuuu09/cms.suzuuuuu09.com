// @vitest-environment happy-dom
import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { hardBreakKeymap } from "@/lib/markdown-commands";

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) {
    view.destroy();
  }
});

/** `|` marks the cursor. */
function openEditor(textWithCursor: string) {
  const cursor = textWithCursor.indexOf("|");
  const doc = textWithCursor.replace("|", "");
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.cursor(cursor),
      extensions: [markdown(), hardBreakKeymap],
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

  it("leaves code blocks alone, where trailing spaces are literal", () => {
    const view = openEditor("```js\nconst a = 1;|\n```");

    expect(pressShiftEnter(view)).toBe(false);
    expect(view.state.doc.toString()).toBe("```js\nconst a = 1;\n```");
  });
});
