import type { AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import { EditorView } from "@codemirror/view";
import {
  Bold,
  Brackets,
  CornerDownLeft,
  Heading2,
  ImagePlus,
  Link,
  List,
  ListTodo,
  Redo2,
  Undo2,
  Video,
} from "lucide-react";
import { type ReactNode, type RefObject, useRef } from "react";
import { Button, type ButtonProps } from "@/components/ui/button";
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
  /** ADR-070: image files chosen from the phone toolbar. */
  onImagesSelected?: (files: File[]) => void;
  /** ADR-080: video files chosen from the phone toolbar. */
  onVideosSelected?: (files: File[]) => void;
}

interface ImageUploadButtonProps {
  onImagesSelected: (files: File[]) => void;
  ariaLabel: string;
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
  className?: string;
  /** Keeps the on-screen keyboard open on the phone (the other toolbar buttons do). */
  keepKeyboardOpen?: boolean;
  /** The file picker's type filter; video buttons pass their containers (ADR-080). */
  accept?: string;
  children: ReactNode;
}

/** Container extensions a bare `video/*` picker filter would miss (ADR-080). */
export const VIDEO_FILE_ACCEPT = "video/*,.mkv,.mov,.m4v,.ogv,.mts,.m2ts";

/**
 * ADR-070: picks image files for upload. Used both in the phone's bottom
 * toolbar and in the editor header on wider screens, so the hidden input
 * and its clearing live in one place.
 */
export function ImageUploadButton({
  onImagesSelected,
  ariaLabel,
  variant,
  size,
  className,
  keepKeyboardOpen = false,
  accept = "image/*",
  children,
}: ImageUploadButtonProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple
        hidden
        aria-label={ariaLabel}
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          // Clearing lets the same file be picked again after a failure.
          event.target.value = "";
          if (files.length > 0) {
            onImagesSelected(files);
          }
        }}
      />
      <Button
        type="button"
        variant={variant}
        size={size}
        className={className}
        aria-label={ariaLabel}
        title={ariaLabel}
        onPointerDown={keepKeyboardOpen ? (event) => event.preventDefault() : undefined}
        onClick={() => inputRef.current?.click()}
      >
        {children}
      </Button>
    </>
  );
}

/**
 * ADR-043: the phone's Markdown toolbar. It sits at the bottom of the page, and
 * the viewport is set to shrink with the on-screen keyboard
 * (`interactive-widget=resizes-content` in void.config.ts), which keeps it just
 * above the keyboard without tracking the keyboard in script.
 */
export function MarkdownToolbar({
  editorHandleRef,
  onImagesSelected,
  onVideosSelected,
}: MarkdownToolbarProps) {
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

  // One horizontally scrolling row (ADR-087): wrapping made the toolbar
  // two rows tall and left little room for the body above the keyboard.
  // The faded right edge cues that more buttons follow; pr-8 matches the
  // fade so the last button scrolls clear of it. Buttons stay
  // 44px tall (ADR-086 Decision 6), since this toolbar only shows below
  // the desktop breakpoint.
  // ADR-090 Decision 5: below lg the row is there only while the body is being
  // edited — the editor cell carries group/editing, and the toolbar buttons
  // keep focus in the editor (onPointerDown preventDefault), so focus-within
  // survives a tap. The extra lg group-hidden keeps the more specific
  // focus-within display from winning over lg:hidden on the desktop.
  return (
    <div
      role="toolbar"
      aria-label="Markdown"
      className="hidden flex-nowrap shrink-0 gap-1 overflow-x-auto border-t border-border/60 bg-background/95 py-1 pl-2 pr-8 [-webkit-mask-image:linear-gradient(to_right,black_calc(100%_-_2rem),transparent)] [mask-image:linear-gradient(to_right,black_calc(100%_-_2rem),transparent)] group-focus-within/editing:flex lg:hidden lg:group-focus-within/editing:hidden"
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
          className="flex h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground active:bg-accent"
        >
          <Icon className="h-5 w-5" />
        </button>
      ))}
      {onImagesSelected && (
        <ImageUploadButton
          onImagesSelected={onImagesSelected}
          ariaLabel="画像を挿入"
          variant="ghost"
          size="icon"
          keepKeyboardOpen
          className="h-11 min-w-11 shrink-0 rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent"
        >
          <ImagePlus className="h-5 w-5" />
        </ImageUploadButton>
      )}
      {onVideosSelected && (
        <ImageUploadButton
          onImagesSelected={onVideosSelected}
          ariaLabel="動画を挿入"
          accept={VIDEO_FILE_ACCEPT}
          variant="ghost"
          size="icon"
          keepKeyboardOpen
          className="h-11 min-w-11 shrink-0 rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent"
        >
          <Video className="h-5 w-5" />
        </ImageUploadButton>
      )}
    </div>
  );
}
