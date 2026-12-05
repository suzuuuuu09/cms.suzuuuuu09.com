import type { CmsRpcClient } from "@cms/api-contract/client";
import {
  type CmsErrorCode,
  type CreatableArticleType,
  creatableArticleTypeSchema,
  slugSchema,
} from "@cms/api-contract/schemas";
import { Plus } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

interface NewArticleDialogProps {
  client: CmsRpcClient;
  onCreated: (articleId: string) => void;
}

// Same limit as createArticleInputSchema.title.
const TITLE_MAX_LENGTH = 300;

const SLUG_FORMAT_MESSAGE =
  "slug は半角英小文字・数字と、間に挟む1つのハイフンだけで指定してください。";

/**
 * Separates the rejection reasons because each needs a different fix:
 * a used slug needs another slug, an existing file may be the article to open instead.
 */
function describeCreateError(
  code: CmsErrorCode | undefined,
  type: CreatableArticleType,
  slug: string,
) {
  switch (code) {
    case "SLUG_ALREADY_USED":
      return `この slug は ${type} の別の記事で使われています。`;
    case "ARTICLE_ALREADY_EXISTS":
      return `${type}/${slug}.md が既にあります。`;
    // The title field is capped at the API limit, so only the slug can fail validation.
    case "VALIDATION_ERROR":
      return SLUG_FORMAT_MESSAGE;
    default:
      return "記事を作成できませんでした。";
  }
}

export function NewArticleDialog({ client, onCreated }: NewArticleDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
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
        const err = (await res.json().catch(() => null)) as {
          error?: { code?: CmsErrorCode };
        } | null;
        setSlugError(describeCreateError(err?.error?.code, type, slug));
        return;
      }

      const created = (await res.json()).data;
      dialogRef.current?.close();
      onCreated(created.id);
    } catch {
      setSlugError("CMS API に接続できませんでした。");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => dialogRef.current?.showModal()}>
        <Plus className="h-4 w-4" />
        新規作成
      </Button>

      <dialog
        ref={dialogRef}
        aria-labelledby="new-article-heading"
        className="m-auto w-[min(28rem,calc(100%-2rem))] rounded-lg border border-border bg-background p-4 text-foreground backdrop:bg-black/40"
      >
        <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)}>
          <h2 id="new-article-heading" className="text-base font-semibold">
            記事を新規作成
          </h2>

          <fieldset className="flex gap-4 text-sm">
            <legend className="mb-1 text-sm font-medium">コレクション</legend>
            {creatableArticleTypeSchema.options.map((option) => (
              <label key={option} className="flex items-center gap-1">
                <input
                  type="radio"
                  name="type"
                  value={option}
                  checked={type === option}
                  onChange={() => setType(option)}
                />
                {option}
              </label>
            ))}
          </fieldset>

          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">slug（必須）</span>
            <input
              required
              value={slug}
              onChange={(event) => setSlug(event.target.value)}
              aria-invalid={slugError !== null}
              aria-describedby="new-article-slug-error"
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              className="rounded-md border border-input bg-background px-2 py-1 font-mono"
            />
            <span className="text-xs text-muted-foreground">
              ファイル名 {type}/{slug || "<slug>"}.md になり、作成後は原則変更しません。
            </span>
            <span id="new-article-slug-error" role="alert" className="text-xs text-destructive">
              {slugError}
            </span>
          </label>

          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">タイトル（任意）</span>
            <input
              value={title}
              maxLength={TITLE_MAX_LENGTH}
              onChange={(event) => setTitle(event.target.value)}
              className="rounded-md border border-input bg-background px-2 py-1"
            />
          </label>

          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => dialogRef.current?.close()}>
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
