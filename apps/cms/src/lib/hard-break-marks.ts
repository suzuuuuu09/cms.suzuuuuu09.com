import { type EditorState, RangeSetBuilder } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { isInCode } from "@/lib/markdown-commands";

const HARD_BREAK = /\S( {2,})$/;
const hardBreakMark = Decoration.mark({ class: "cm-hard-break" });

/**
 * Marks the two trailing spaces of a hard line break (R-19) so they show as `↵`,
 * as the Obsidian `enter2.css` snippet did. Only a decoration: the spaces stay
 * in the text exactly as typed.
 */
function markHardBreaks(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const { state } = view;

  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to;) {
      const line = state.doc.lineAt(pos);
      addMark(state, builder, line.from, line.text);
      pos = line.to + 1;
    }
  }

  return builder.finish();
}

function addMark(
  state: EditorState,
  builder: RangeSetBuilder<Decoration>,
  lineFrom: number,
  text: string,
) {
  const spaces = HARD_BREAK.exec(text)?.[1];
  if (!spaces) {
    return;
  }

  const end = lineFrom + text.length;
  // In code the spaces are literal text, not a line break.
  if (!isInCode(state, end)) {
    builder.add(end - spaces.length, end, hardBreakMark);
  }
}

export const hardBreakMarks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = markHardBreaks(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = markHardBreaks(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);
