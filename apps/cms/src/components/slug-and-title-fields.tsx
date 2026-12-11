import type { CreatableArticleType } from "@cms/api-contract/schemas";
import { useId } from "react";
import {
  FIELD_CLASS,
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_LABEL_CLASS,
} from "@/components/ui/styles";
import { cn } from "@/lib/utils";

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
      <div className="flex flex-col gap-1">
        <label className="flex flex-col gap-1 text-sm">
          <span className={FIELD_LABEL_CLASS}>slug（必須）</span>
          <input
            required
            value={slug}
            onChange={(event) => onSlugChange(event.target.value)}
            aria-invalid={error !== null}
            aria-describedby={error ? `${hintId} ${errorId}` : hintId}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            className={cn(FIELD_CLASS, "font-mono")}
          />
          <span id={hintId} className={FIELD_HINT_CLASS}>
            半角英小文字・数字・ハイフン（例：my-article-1）
          </span>
          <span id={errorId} role="alert" className={FIELD_ERROR_CLASS}>
            {error}
          </span>
        </label>

        <details className={FIELD_HINT_CLASS}>
          <summary className="cursor-pointer">詳しく</summary>
          <span>
            半角英小文字・数字とハイフンで指定してください（例：my-article-1）。ハイフンは最初・最後・連続では使えず、120文字以内です。ファイル名{" "}
            {type}/{slug || "<slug>"}.md になり、作成後は原則変更しません。
          </span>
        </details>
      </div>

      <label className="flex flex-col gap-1 text-sm">
        <span className={FIELD_LABEL_CLASS}>タイトル（任意）</span>
        <input
          value={title}
          maxLength={TITLE_MAX_LENGTH}
          onChange={(event) => onTitleChange(event.target.value)}
          className={FIELD_CLASS}
        />
      </label>
    </>
  );
}
