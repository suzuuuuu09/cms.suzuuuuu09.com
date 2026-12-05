import type { AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import { EditorView } from "@codemirror/view";
import {
  Bold,
  Brackets,
  CornerDownLeft,
  Heading2,
  Link,
  List,
  ListTodo,
  Redo2,
  Undo2,
} from "lucide-react";
import type { RefObject } from "react";
import {
  HEADING_MARKER,
  insertHardBreak,
  insertLink,
  LIST_MARKER,
  startArticleReference,
  toggleLinePrefix,
  wrapSelection,
} from "@/lib/markdown-commands";

interface MarkdownToolbarProps {
  editorHandleRef: RefObject<AtomicCodeMirrorEditorHandle | null>;
}

/**
 * ADR-043: the phone's Markdown toolbar. It sits at the bottom of the page, and
 * the viewport is set to shrink with the on-screen keyboard
 * (`interactive-widget=resizes-content` in void.config.ts), which keeps it just
 * above the keyboard without tracking the keyboard in script.
 */
export function MarkdownToolbar({ editorHandleRef }: MarkdownToolbarProps) {
  const run = (command: (view: EditorView) => boolean) => {
    const dom = editorHandleRef.current?.getContentDOM();
    const view = dom ? EditorView.findFromDOM(dom) : null;
    if (view) {
      command(view);
      view.focus();
    }
  };

  const buttons = [
    {
      label: "見出し",
      Icon: Heading2,
      action: () => run((v) => toggleLinePrefix(v, "## ", HEADING_MARKER)),
    },
    { label: "太字", Icon: Bold, action: () => run((v) => wrapSelection(v, "**")) },
    {
      label: "リスト",
      Icon: List,
      action: () => run((v) => toggleLinePrefix(v, "- ", LIST_MARKER)),
    },
    {
      label: "タスク",
      Icon: ListTodo,
      action: () => run((v) => toggleLinePrefix(v, "- [ ] ", LIST_MARKER)),
    },
    { label: "リンク", Icon: Link, action: () => run(insertLink) },
    { label: "記事を参照", Icon: Brackets, action: () => run(startArticleReference) },
    { label: "強制改行", Icon: CornerDownLeft, action: () => run(insertHardBreak) },
    { label: "元に戻す", Icon: Undo2, action: () => editorHandleRef.current?.undo() },
    { label: "やり直す", Icon: Redo2, action: () => editorHandleRef.current?.redo() },
  ];

  return (
    <div
      role="toolbar"
      aria-label="Markdown"
      className="flex shrink-0 gap-1 overflow-x-auto border-t border-border bg-background px-2 py-1 lg:hidden"
    >
      {buttons.map(({ label, Icon, action }) => (
        <button
          key={label}
          type="button"
          aria-label={label}
          title={label}
          // Taking focus would close the on-screen keyboard after every tap.
          onPointerDown={(event) => event.preventDefault()}
          onClick={action}
          className="flex h-9 min-w-9 items-center justify-center rounded-md hover:bg-muted"
        >
          <Icon className="h-4 w-4" />
        </button>
      ))}
    </div>
  );
}
