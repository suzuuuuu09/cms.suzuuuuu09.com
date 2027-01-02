import { startCompletion } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { type Extension, EditorSelection, type EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap, ViewPlugin } from "@codemirror/view";
import { imageReferenceForKey, isImageFile } from "@/lib/image-conversion";
import { isVideoFile } from "@/lib/video-conversion";

const CODE_NODES = new Set(["FencedCode", "CodeBlock", "InlineCode"]);

export function isInCode(state: EditorState, pos: number): boolean {
  for (let node = syntaxTree(state).resolveInner(pos, -1); node.parent; node = node.parent) {
    if (CODE_NODES.has(node.name) && node.from < pos && pos < node.to) {
      return true;
    }
  }
  return false;
}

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

export const hardBreakKeymap = Prec.highest(
  keymap.of([{ key: "Shift-Enter", run: insertHardBreak }]),
);

export const HEADING_MARKER = /^( {0,3})#{1,6} /;
export const LIST_MARKER = /^(\s*)(?:[-*+] |\d+\. )(?:\[[ xX]\] )?/;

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

  const changeSet = state.changes(changes);
  view.dispatch({
    changes: changeSet,
    selection: state.selection.map(changeSet, 1),
    userEvent: "input",
  });
  return true;
}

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

export function startArticleReference(view: EditorView): boolean {
  view.dispatch(view.state.replaceSelection("[["), { userEvent: "input" });
  startCompletion(view);
  return true;
}

export function insertImageReference(view: EditorView, pos: number, key: string): boolean {
  const { state } = view;
  const clamped = Math.max(0, Math.min(pos, state.doc.length));
  if (isInCode(state, clamped)) {
    return false;
  }
  const text = imageReferenceForKey(key);
  const main = state.selection.main;
  const moveCursor = main.empty && main.head === clamped;
  const before = state.doc;
  view.dispatch({
    changes: { from: clamped, to: clamped, insert: text },
    ...(moveCursor ? { selection: { anchor: clamped + text.length } } : {}),
    userEvent: "input",
  });
  return !view.state.doc.eq(before);
}

export interface ImageInsertTracker {
  pos: number | null;
}

export function imageInsertTrackerExtension(
  getTrackers: () => readonly ImageInsertTracker[],
): Extension {
  return ViewPlugin.define(() => ({
    update(update) {
      if (update.changes.empty) {
        return;
      }
      for (const tracker of getTrackers()) {
        if (tracker.pos !== null) {
          tracker.pos = update.changes.mapPos(tracker.pos, 1);
        }
      }
    },
  }));
}

export type ImageFilesHandler = (files: File[], pos: number) => void;

function mediaFilesIn(data: { files: ArrayLike<{ type: string; name?: string }> } | null): File[] {
  if (!data) {
    return [];
  }
  const files: File[] = [];
  for (let index = 0; index < data.files.length; index += 1) {
    const file = data.files[index];
    if (file && (isImageFile(file) || isVideoFile(file))) {
      files.push(file as File);
    }
  }
  return files;
}

export function imagePasteDropExtension(onImageFiles: ImageFilesHandler): Extension {
  return Prec.highest(
    EditorView.domEventHandlers({
      paste(event, view) {
        const files = mediaFilesIn(event.clipboardData);
        if (files.length === 0) {
          return false;
        }
        event.preventDefault();
        onImageFiles(files, view.state.selection.main.head);
        return true;
      },
      drop(event, view) {
        const files = mediaFilesIn(event.dataTransfer);
        if (files.length === 0) {
          return false;
        }
        event.preventDefault();
        const pos =
          view.posAtCoords({ x: event.clientX, y: event.clientY }) ??
          view.state.selection.main.head;
        onImageFiles(files, pos);
        return true;
      },
      dragover(event) {
        if (mediaFilesIn(event.dataTransfer).length === 0) {
          return false;
        }
        event.preventDefault();
        return true;
      },
    }),
  );
}
