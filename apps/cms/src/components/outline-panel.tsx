import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { useMemo, useRef, useState } from "react";
import { LIST_ROW_CLASS } from "@/components/ui/styles";
import { cn } from "@/lib/utils";

export interface OutlineHeading {
  level: number;
  text: string;
  /** Document position of the heading line, to move the cursor there. */
  from: number;
}

const HEADING_NODE = /^(ATXHeading|SetextHeading)([1-6])$/;

/**
 * True on touch-first devices, where focusing the editor after an outline
 * jump would open the on-screen keyboard over the heading being read.
 * Callers that also close a sheet on the way back use this to keep that
 * return focus from reopening the keyboard (ADR-086 / mobile editor).
 */
export function isCoarsePointer(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  );
}

// The editor parses lazily around the viewport; without this a long article's
// later headings would be missing until scrolled to.
const FULL_PARSE_BUDGET_MS = 50;

// From the syntax tree rather than lines starting with `#`, so `#` lines in
// code blocks and front-matter-like text are not taken for headings.
export function readOutline(state: EditorState): OutlineHeading[] {
  const headings: OutlineHeading[] = [];

  const tree = ensureSyntaxTree(state, state.doc.length, FULL_PARSE_BUDGET_MS) ?? syntaxTree(state);

  tree.iterate({
    enter(node) {
      const [, kind, level] = HEADING_NODE.exec(node.name) ?? [];
      if (!kind || !level) {
        return;
      }

      const text =
        kind === "ATXHeading"
          ? state.doc
              .lineAt(node.from)
              .text.replace(/^\s*#{1,6}\s*/, "")
              .replace(/\s+#+\s*$/, "")
          : // Everything above the `===`/`---` underline, which may span lines.
            state.sliceDoc(node.from, state.doc.lineAt(node.to).from).replace(/\s+/g, " ");

      headings.push({ level: Number(level), text: text.trim(), from: node.from });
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

        // Most keystrokes leave the headings as they were; publishing an equal
        // list would still re-render the editor's whole side pane.
        let published = "";
        const publish = (state: EditorState) => {
          const next = readOutline(state);
          const key = JSON.stringify(next);
          if (key !== published) {
            published = key;
            setHeadings(next);
          }
        };
        publish(view.state);

        return {
          update(update: ViewUpdate) {
            if (update.docChanged || syntaxTree(update.state) !== syntaxTree(update.startState)) {
              publish(update.state);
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
    // A touch jump is for reading: focusing would raise the keyboard over
    // the heading. Fine pointers keep the editor focus to type straight on.
    if (!isCoarsePointer()) {
      view.focus();
    }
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
            className={cn(LIST_ROW_CLASS, "py-2")}
          >
            {/* text-overflow needs a real child: a bare text node in a flex row ends without the ellipsis. */}
            <span className="min-w-0 flex-1 truncate">{heading.text || "（空の見出し）"}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
