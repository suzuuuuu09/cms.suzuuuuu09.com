import type { CreatableArticleType } from "@cms/api-contract/schemas";
import { useId } from "react";

// Same limit as createArticleInputSchema.title and duplicateArticleInputSchema.title.
const TITLE_MAX_LENGTH = 300;

interface SlugAndTitleFieldsProps {
  type: CreatableArticleType;
  slug: string;
  title: string;
  error: string | null;
  onSlugChange: (slug: string) => void;
  onTitleChange: (title: string) => void;
}

export function SlugAndTitleFields({
  type,
  slug,
  title,
  error,
  onSlugChange,
  onTitleChange,
}: SlugAndTitleFieldsProps) {
  const errorId = useId();
  const hintId = useId();

  return (
    <>
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">slug（必須）</span>
        <input
          required
          value={slug}
          onChange={(event) => onSlugChange(event.target.value)}
          aria-invalid={error !== null}
          aria-describedby={error ? `${hintId} ${errorId}` : hintId}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          className="rounded-md border border-input bg-background px-2 py-1 font-mono"
        />
        <span id={hintId} className="text-xs text-muted-foreground">
          半角英小文字・数字とハイフンで指定してください（例：my-article-1）。ハイフンは最初・最後・連続では使えず、120文字以内です。ファイル名{" "}
          {type}/{slug || "<slug>"}.md になり、作成後は原則変更しません。
        </span>
        <span id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </span>
      </label>

      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">タイトル（任意）</span>
        <input
          value={title}
          maxLength={TITLE_MAX_LENGTH}
          onChange={(event) => onTitleChange(event.target.value)}
          className="rounded-md border border-input bg-background px-2 py-1"
        />
      </label>
    </>
  );
}
