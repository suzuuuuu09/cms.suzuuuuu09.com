import { syntaxTree } from "@codemirror/language";
import { type EditorState, Prec } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";

const CODE_NODES = new Set(["FencedCode", "CodeBlock", "InlineCode"]);

function isInCode(state: EditorState, pos: number): boolean {
  for (let node = syntaxTree(state).resolveInner(pos, -1); node.parent; node = node.parent) {
    if (CODE_NODES.has(node.name)) {
      return true;
    }
  }
  return false;
}

/**
 * R-19: two trailing spaces and a newline, the Markdown hard line break that the
 * Obsidian `enter2.md` script used to insert.
 */
export function insertHardBreak(view: EditorView): boolean {
  // Trailing spaces in code are literal text, not a line break, so the
  // ordinary newline handling takes over there.
  if (view.composing || isInCode(view.state, view.state.selection.main.head)) {
    return false;
  }

  view.dispatch(view.state.replaceSelection("  \n"), {
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

// Above the editor's own Enter handling, which would otherwise continue lists.
export const hardBreakKeymap = Prec.highest(
  keymap.of([{ key: "Shift-Enter", run: insertHardBreak }]),
);
