import { type CreatableArticleType, slugSchema } from "@cms/api-contract/schemas";
import { type FormEvent, type MouseEvent, useId, useRef, useState } from "react";
import { SlugAndTitleFields } from "@/components/slug-and-title-fields";
import { Button } from "@/components/ui/button";
import {
  DIALOG_BODY_CLASS,
  DIALOG_CLASS,
  DIALOG_FOOTER_CLASS,
  DIALOG_FRAME_CLASS,
  DIALOG_TITLE_CLASS,
  FIELD_HINT_CLASS,
} from "@/components/ui/styles";
import { SLUG_FORMAT_MESSAGE } from "@/lib/article-creation";

interface DuplicateArticleDialogProps {
  type: CreatableArticleType;
  disabled: boolean;
  /** Read when the dialog opens, so it shows the title as edited so far. */
  readSourceTitle: () => string;
  /** `title` is omitted when unchanged. Resolves to why the copy was not made, or `null`. */
  onDuplicate: (input: { slug: string; title?: string }) => Promise<string | null>;
}

export function DuplicateArticleDialog({
  type,
  disabled,
  readSourceTitle,
  onDuplicate,
}: DuplicateArticleDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const headingId = useId();
  const [slug, setSlug] = useState("");
  const [sourceTitle, setSourceTitle] = useState("");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const open = (event: MouseEvent<HTMLButtonElement>) => {
    openerRef.current = event.currentTarget;
    const current = readSourceTitle();
    setSlug("");
    setSourceTitle(current);
    setTitle(current);
    setError(null);
    dialogRef.current?.showModal();
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();

    if (!slugSchema.safeParse(slug).success) {
      setError(SLUG_FORMAT_MESSAGE);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      setError(await onDuplicate({ slug, ...(title === sourceTitle ? {} : { title }) }));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Button size="sm" variant="outline" className="h-6" disabled={disabled} onClick={open}>
        複製
      </Button>

      <dialog
        ref={dialogRef}
        aria-labelledby={headingId}
        onClose={() => openerRef.current?.focus()}
        // Closing now would not stop the request, which then opens the copy unexpectedly.
        onCancel={(event) => submitting && event.preventDefault()}
        className={DIALOG_CLASS}
      >
        <form onSubmit={(event) => void handleSubmit(event)}>
          <div className={DIALOG_FRAME_CLASS}>
            <h2 id={headingId} className={DIALOG_TITLE_CLASS}>
              記事を複製
            </h2>

            <div className={DIALOG_BODY_CLASS}>
              <p className={FIELD_HINT_CLASS}>
                本文と Frontmatter
                を引き継いだ新しい下書きを作ります。公開状態と公開日時は引き継ぎません。
              </p>

              <SlugAndTitleFields
                type={type}
                slug={slug}
                title={title}
                error={error}
                onSlugChange={setSlug}
                onTitleChange={setTitle}
              />
            </div>

            <div className={DIALOG_FOOTER_CLASS}>
              <Button
                type="button"
                variant="outline"
                disabled={submitting}
                onClick={() => dialogRef.current?.close()}
              >
                キャンセル
              </Button>
              <Button type="submit" disabled={submitting || disabled}>
                複製する
              </Button>
            </div>
          </div>
        </form>
      </dialog>
    </>
  );
}
