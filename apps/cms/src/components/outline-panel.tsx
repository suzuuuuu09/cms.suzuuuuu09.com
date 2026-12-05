import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { useMemo, useRef, useState } from "react";

export interface OutlineHeading {
  level: number;
  text: string;
  /** Document position of the heading line, to move the cursor there. */
  from: number;
}

const HEADING_NODE = /^(?:ATXHeading|SetextHeading)([1-6])$/;

// From the syntax tree rather than lines starting with `#`, so `#` lines in
// code blocks and front-matter-like text are not taken for headings.
export function readOutline(state: EditorState): OutlineHeading[] {
  const headings: OutlineHeading[] = [];

  syntaxTree(state).iterate({
    enter(node) {
      const level = HEADING_NODE.exec(node.name)?.[1];
      if (!level) {
        return;
      }

      const line = state.doc.lineAt(node.from);
      const text = line.text
        .replace(/^\s*#{1,6}\s*/, "")
        .replace(/\s+#+\s*$/, "")
        .trim();
      headings.push({ level: Number(level), text, from: node.from });
      return false;
    },
  });

  return headings;
}

/**
 * Atomic Editor only reports the text, and the outline also needs the parse
 * tree (finished in the background after mount) and the view to jump with.
 */
export function useOutline() {
  const [headings, setHeadings] = useState<OutlineHeading[]>([]);
  const viewRef = useRef<EditorView | null>(null);

  // Atomic Editor captures extensions at mount; a stable value avoids a remount.
  const extension = useMemo(
    () =>
      ViewPlugin.define((view) => {
        viewRef.current = view;
        setHeadings(readOutline(view.state));

        return {
          update(update: ViewUpdate) {
            if (update.docChanged || syntaxTree(update.state) !== syntaxTree(update.startState)) {
              setHeadings(readOutline(update.state));
            }
          },
          destroy() {
            if (viewRef.current === view) {
              viewRef.current = null;
            }
          },
        };
      }),
    [],
  );

  const jumpTo = (heading: OutlineHeading) => {
    const view = viewRef.current;
    if (!view) {
      return;
    }

    view.dispatch({
      selection: { anchor: heading.from },
      effects: EditorView.scrollIntoView(heading.from, { y: "start" }),
    });
    view.focus();
  };

  return { headings, extension, jumpTo };
}

interface OutlinePanelProps {
  headings: OutlineHeading[];
  onSelect: (heading: OutlineHeading) => void;
}

export function OutlinePanel({ headings, onSelect }: OutlinePanelProps) {
  if (headings.length === 0) {
    return <p className="p-4 text-sm text-muted-foreground">見出しはありません。</p>;
  }

  const topLevel = Math.min(...headings.map((heading) => heading.level));

  return (
    <ul className="flex flex-col py-2 text-sm">
      {headings.map((heading) => (
        <li key={heading.from}>
          <button
            type="button"
            onClick={() => onSelect(heading)}
            style={{ paddingInlineStart: `${1 + (heading.level - topLevel)}rem` }}
            className="w-full truncate py-1 pr-4 text-left hover:bg-muted"
          >
            {heading.text || "（空の見出し）"}
          </button>
        </li>
      ))}
    </ul>
  );
}
