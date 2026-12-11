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
        onClick={(event) => {
          openerRef.current = event.currentTarget;
          dialogRef.current?.showModal();
        }}
      >
        <Plus className="h-4 w-4" />
        新規作成
      </Button>

      <dialog
        ref={dialogRef}
        aria-labelledby="new-article-heading"
        onClose={() => openerRef.current?.focus()}
        // Closing now would not stop the request, which then opens the new article unexpectedly.
        onCancel={(event) => submitting && event.preventDefault()}
        className="m-auto w-[min(28rem,calc(100%-2rem))] rounded-lg border border-border bg-background p-4 text-foreground backdrop:bg-black/40"
      >
        <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)}>
          <h2 id="new-article-heading" className="text-base font-semibold">
            記事を新規作成
          </h2>

          <fieldset className="flex gap-4 text-sm">
            <legend className="mb-1 text-sm font-medium">コレクション</legend>
            {creatableArticleTypeSchema.options.map((option) => (
              <label
                key={option}
                // The label is the tap target, so it takes the 44px coarse-pointer
                // height (#93's rule covers buttons and inputs, not labels);
                // the radio itself keeps its own size.
                className={`flex items-center gap-1 pointer-coarse:min-h-11 ${type === option ? "font-bold" : ""}`}
              >
                <input
                  type="radio"
                  name="type"
                  value={option}
                  checked={type === option}
                  onChange={() => setType(option)}
                />
                {TYPE_LABELS[option]}
              </label>
            ))}
          </fieldset>

          <SlugAndTitleFields
            type={type}
            slug={slug}
            title={title}
            error={slugError}
            onSlugChange={setSlug}
            onTitleChange={setTitle}
          />

          <div className="flex justify-end gap-2">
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
        </form>
      </dialog>
    </>
  );
}
