import type { CmsRpcClient } from "@cms/api-contract/client";
import {
  type CreatableArticleType,
  creatableArticleTypeSchema,
  slugSchema,
} from "@cms/api-contract/schemas";
import { Plus } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { describeThrownError, formatApiErrorDisplay } from "@/lib/api-error-display";
import { SLUG_FORMAT_MESSAGE, describeCreateError } from "@/lib/article-creation";
import { parseApiErrorResponse } from "@/lib/sync-polling";
import { SlugAndTitleFields } from "@/components/slug-and-title-fields";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  DIALOG_BODY_CLASS,
  DIALOG_FOOTER_CLASS,
  DIALOG_FRAME_CLASS,
  DIALOG_TITLE_CLASS,
  FIELD_LABEL_CLASS,
  SEGMENT_GROUP_CLASS,
  segmentClass,
} from "@/components/ui/styles";
import { cn } from "@/lib/utils";

interface NewArticleDialogProps {
  client: CmsRpcClient;
  onCreated: (articleId: string) => void;
}

// Shown names match the article list tabs; the stored values stay blog/product.
const TYPE_LABELS: Record<CreatableArticleType, string> = {
  blog: "ブログ",
  product: "作品",
};

export function NewArticleDialog({ client, onCreated }: NewArticleDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const [type, setType] = useState<CreatableArticleType>("blog");
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [slugError, setSlugError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();

    if (!slugSchema.safeParse(slug).success) {
      setSlugError(SLUG_FORMAT_MESSAGE);
      return;
    }

    setSubmitting(true);
    setSlugError(null);
    try {
      const res = await client.api.articles.$post({
        json: { type, slug, ...(title.trim() ? { title: title.trim() } : {}) },
      });

      if (!res.ok) {
        const parsed = await parseApiErrorResponse(res);
        setSlugError(describeCreateError(parsed.code, type, slug, formatApiErrorDisplay(parsed)));
        return;
      }

      const created = (await res.json()).data;
      dialogRef.current?.close();
      onCreated(created.id);
    } catch (error) {
      setSlugError(describeThrownError(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        title="新規作成"
        className="max-lg:w-9 max-lg:px-0 pointer-coarse:max-lg:w-11"
        onClick={(event) => {
          openerRef.current = event.currentTarget;
          dialogRef.current?.showModal();
        }}
      >
        <Plus className="h-4 w-4" />
        {/* The phone drawer has no room for the words beside the heading and the other buttons. */}
        <span className="max-lg:sr-only">新規作成</span>
      </Button>

      <ModalDialog
        dialogRef={dialogRef}
        aria-labelledby="new-article-heading"
        onClose={() => openerRef.current?.focus()}
        // Closing now would not stop the request, which then opens the new article unexpectedly.
        closeDisabled={submitting}
      >
        <form onSubmit={(event) => void handleSubmit(event)}>
          <div className={DIALOG_FRAME_CLASS}>
            <h2 id="new-article-heading" className={DIALOG_TITLE_CLASS}>
              記事を新規作成
            </h2>

            <div className={DIALOG_BODY_CLASS}>
              <fieldset className="flex flex-col gap-1">
                <legend className={FIELD_LABEL_CLASS}>コレクション</legend>
                <div className={SEGMENT_GROUP_CLASS}>
                  {creatableArticleTypeSchema.options.map((option) => (
                    <label
                      key={option}
                      className={cn(
                        segmentClass(type === option),
                        "flex items-center pointer-coarse:min-h-11 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring",
                      )}
                    >
                      <input
                        type="radio"
                        name="type"
                        value={option}
                        checked={type === option}
                        onChange={() => setType(option)}
                        className="sr-only"
                      />
                      {TYPE_LABELS[option]}
                    </label>
                  ))}
                </div>
              </fieldset>

              <SlugAndTitleFields
                type={type}
                slug={slug}
                title={title}
                error={slugError}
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
              <Button type="submit" disabled={submitting}>
                作成
              </Button>
            </div>
          </div>
        </form>
      </ModalDialog>
    </>
  );
}
