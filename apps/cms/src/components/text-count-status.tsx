import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useMemo, useState } from "react";
import { countText, type TextCount } from "@/lib/word-count";

export interface DocumentCount {
  total: TextCount;
  /** Only while a non-empty range is selected; multiple ranges count together. */
  selection: TextCount | null;
}

function countState(state: EditorState): DocumentCount {
  const ranges = state.selection.ranges.filter((range) => !range.empty);
  const selectedText = ranges.map((range) => state.sliceDoc(range.from, range.to)).join("\n");

  return {
    total: countText(state.doc.toString()),
    selection: ranges.length > 0 ? countText(selectedText) : null,
  };
}

/**
 * Atomic Editor reports text changes but not selection changes, so the count is
 * driven by a CodeMirror update listener passed through its `extensions` prop.
 * Until the first update, the count comes from the body the editor opened with.
 */
export function useDocumentCount(openedBody: string) {
  const [reported, setReported] = useState<DocumentCount | null>(null);

  // Atomic Editor captures extensions at mount; a stable value avoids a remount.
  const extension = useMemo(
    () =>
      EditorView.updateListener.of((update) => {
        if (update.docChanged || update.selectionSet) {
          setReported(countState(update.state));
        }
      }),
    [],
  );

  const opened = useMemo(() => ({ total: countText(openedBody), selection: null }), [openedBody]);

  return { count: reported ?? opened, extension };
}

function formatNumber(value: number): string {
  return value.toLocaleString("ja-JP");
}

function formatCount({ characters, words }: TextCount): string {
  return `${formatNumber(characters)} 文字 ${formatNumber(words)} 語`;
}

/** PC: shown in the status line below the editor (ADR-052). */
export function DocumentCountLong({ count }: { count: DocumentCount }) {
  const total = formatCount(count.total);
  return (
    <span aria-label="文字数と単語数" className="tabular-nums">
      {count.selection ? `選択 ${formatCount(count.selection)} / ${total}` : total}
    </span>
  );
}

/** Phone: total characters only, next to the save status, because the header is narrow. */
export function DocumentCountShort({ count }: { count: DocumentCount }) {
  return (
    <span aria-label="文字数" className="tabular-nums">
      {formatNumber(count.total.characters)}字
    </span>
  );
}
