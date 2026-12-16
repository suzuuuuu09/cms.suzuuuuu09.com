import { editFrontmatterField, readFrontmatter } from "@cms/api-contract/schemas";
import { useEffect, useRef } from "react";

interface ArticleTitleFieldProps {
  frontmatterRaw: string;
  readOnly: boolean;
  onChange: (frontmatterRaw: string) => void;
  onEnter: () => void;
}

export function ArticleTitleField({
  frontmatterRaw,
  readOnly,
  onChange,
  onEnter,
}: ArticleTitleFieldProps) {
  const read = readFrontmatter(frontmatterRaw);
  const title = read.ok && typeof read.fields.title === "string" ? read.fields.title : "";
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // field-sizing is unsupported in iOS Safari, so height follows scrollHeight instead.
  // Any width change rewraps the title: rotating the phone, or toggling the
  // desktop side pane, which resizes the field without a window resize.
  useEffect(() => {
    const element = textareaRef.current;

    if (!element) {
      return;
    }

    const fit = () => {
      element.style.height = "auto";
      element.style.height = `${element.scrollHeight}px`;
    };

    fit();

    if (typeof ResizeObserver === "undefined") {
      return;
    }

    // Only width matters; refitting on our own height change would loop.
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth !== width) {
        width = element.clientWidth;
        fit();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [title]);

  return (
    <div
      className="article-enter-title mx-auto w-full px-5 pt-8 lg:px-8 lg:pt-[12vh]"
      style={{ maxWidth: "var(--atomic-editor-measure)" }}
    >
      <textarea
        ref={textareaRef}
        rows={1}
        aria-label="タイトル"
        placeholder={read.ok ? "タイトル" : "Frontmatter を直すとタイトルを書けます"}
        disabled={!read.ok}
        readOnly={readOnly}
        value={title}
        className="block w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-[1.5rem] font-medium leading-snug tracking-[-0.01em] text-foreground outline-none placeholder:text-muted-foreground/40 lg:text-[1.75rem]"
        onChange={(event) => {
          const value = event.target.value.replace(/\r\n|\r|\n/g, " ");
          onChange(editFrontmatterField(frontmatterRaw, "title", value || null));
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            onEnter();
          }
        }}
      />
    </div>
  );
}
