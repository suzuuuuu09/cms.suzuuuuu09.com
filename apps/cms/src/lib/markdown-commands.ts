import { startCompletion } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState, Prec } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";

const CODE_NODES = new Set(["FencedCode", "CodeBlock", "InlineCode"]);

export function isInCode(state: EditorState, pos: number): boolean {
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

export const HEADING_MARKER = /^#{1,6} /;
export const LIST_MARKER = /^(?:[-*+] |\d+\. )(?:\[[ xX]\] )?/;

/**
 * Puts `prefix` at the start of every selected line, replacing whatever marker
 * of the same family is there (a `###` heading becomes `##`, a list item a
 * task); lines that already carry exactly `prefix` lose it instead.
 */
export function toggleLinePrefix(view: EditorView, prefix: string, family: RegExp): boolean {
  const { state } = view;
  const lineNumbers = new Set<number>();
  for (const range of state.selection.ranges) {
    const last = state.doc.lineAt(range.to).number;
    for (let number = state.doc.lineAt(range.from).number; number <= last; number++) {
      lineNumbers.add(number);
    }
  }

  const changes = [...lineNumbers].map((number) => {
    const line = state.doc.line(number);
    const existing = family.exec(line.text)?.[0] ?? "";
    return {
      from: line.from,
      to: line.from + existing.length,
      insert: existing === prefix ? "" : prefix,
    };
  });

  view.dispatch({ changes, userEvent: "input" });
  return true;
}

/** Wraps each selection in `mark`, or leaves the cursor between a pair of them. */
export function wrapSelection(view: EditorView, mark: string): boolean {
  view.dispatch(
    view.state.changeByRange((range) => ({
      changes: [
        { from: range.from, insert: mark },
        { from: range.to, insert: mark },
      ],
      range: EditorSelection.range(range.from + mark.length, range.to + mark.length),
    })),
    { userEvent: "input" },
  );
  return true;
}

/** `[selected text]()` with the cursor where the URL goes. */
export function insertLink(view: EditorView): boolean {
  view.dispatch(
    view.state.changeByRange((range) => {
      const text = view.state.sliceDoc(range.from, range.to);
      const insert = `[${text}]()`;
      return {
        changes: { from: range.from, to: range.to, insert },
        range: EditorSelection.cursor(range.from + insert.length - 1),
      };
    }),
    { userEvent: "input" },
  );
  return true;
}

/** Types `[[` and opens the article list that `[[` offers (R-26). */
export function startArticleReference(view: EditorView): boolean {
  view.dispatch(view.state.replaceSelection("[["), { userEvent: "input" });
  startCompletion(view);
  return true;
}
