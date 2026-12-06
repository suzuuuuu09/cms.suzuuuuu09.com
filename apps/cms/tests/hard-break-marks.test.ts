// @vitest-environment happy-dom
import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { hardBreakMarks } from "@/lib/hard-break-marks";

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) {
    view.destroy();
  }
});

function marked(view: EditorView): string[] {
  return Array.from(view.dom.querySelectorAll(".cm-hard-break"), (el) => el.textContent ?? "");
}

describe("hard line break marks", () => {
  it("marks the trailing spaces of a hard break without changing the text", () => {
    const view = renderWith("一行目  \n二行目\n三行目   \n");

    expect(marked(view)).toEqual(["  ", "   "]);
    expect(view.state.doc.toString()).toBe("一行目  \n二行目\n三行目   \n");
  });

  it("leaves single trailing spaces, blank lines and code alone", () => {
    const view = renderWith("一つだけ \n  \n```\ncode  \n```\n");

    expect(marked(view)).toEqual([]);
  });
});

function renderWith(doc: string) {
  const state = EditorState.create({ doc, extensions: [markdown(), hardBreakMarks] });
  ensureSyntaxTree(state, state.doc.length, 1000);
  const view = new EditorView({ state, parent: document.body });
  views.push(view);
  return view;
}
