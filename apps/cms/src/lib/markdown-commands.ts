import { startCompletion } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState, Prec } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";

const CODE_NODES = new Set(["FencedCode", "CodeBlock", "InlineCode"]);

// Strictly inside: a cursor right after the closing backtick of inline code
// touches the node but types outside it.
export function isInCode(state: EditorState, pos: number): boolean {
  for (let node = syntaxTree(state).resolveInner(pos, -1); node.parent; node = node.parent) {
    if (CODE_NODES.has(node.name) && node.from < pos && pos < node.to) {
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
  const { state } = view;
  if (view.composing || state.selection.ranges.some((range) => isInCode(state, range.head))) {
    return false;
  }

  view.dispatch(state.replaceSelection("  \n"), {
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

// Above the editor's own Enter handling, which would otherwise continue lists.
export const hardBreakKeymap = Prec.highest(
  keymap.of([{ key: "Shift-Enter", run: insertHardBreak }]),
);

// Group 1 is the indentation, which stays put so nested items keep their level.
export const HEADING_MARKER = /^( {0,3})#{1,6} /;
export const LIST_MARKER = /^(\s*)(?:[-*+] |\d+\. )(?:\[[ xX]\] )?/;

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
    const match = family.exec(line.text);
    const indent = match?.[1] ?? /^\s*/.exec(line.text)?.[0] ?? "";
    const existing = match ? match[0].slice(indent.length) : "";
    const start = line.from + indent.length;

    return {
      from: start,
      to: start + existing.length,
      insert: existing === prefix ? "" : prefix,
    };
  });

  // Mapped forward so a cursor at the line start ends up after the new marker,
  // ready to type the item, instead of staying in front of it.
  const changeSet = state.changes(changes);
  view.dispatch({
    changes: changeSet,
    selection: state.selection.map(changeSet, 1),
    userEvent: "input",
  });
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
