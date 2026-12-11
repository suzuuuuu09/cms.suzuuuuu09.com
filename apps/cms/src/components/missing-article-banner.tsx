import type { ArticleType } from "@cms/api-contract/schemas";
import { useId } from "react";
import { Button } from "@/components/ui/button";
import {
  ACTION_LINK_CLASS,
  FIELD_CLASS,
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_LABEL_CLASS,
} from "@/components/ui/styles";

interface MissingArticleBannerProps {
  articleType: ArticleType;
  hasUnsyncedChange: boolean;
  recreateSlug: string;
  recreating: boolean;
  recreateError: string | null;
  onChangeRecreateSlug: (slug: string) => void;
  onRecreate: () => void;
  onDiscardLocal: () => void;
  onOpenList?: () => void;
}

export function MissingArticleBanner({
  articleType,
  hasUnsyncedChange,
  recreateSlug,
  recreating,
  recreateError,
  onChangeRecreateSlug,
  onRecreate,
  onDiscardLocal,
  onOpenList,
}: MissingArticleBannerProps) {
  const slugInputId = useId();

  if (!hasUnsyncedChange) {
    return (
      <div role="alert" className="flex w-full flex-col items-start gap-2">
        <p className={FIELD_ERROR_CLASS}>
          この記事はリモートで見つかりません（削除または移動されました）。
        </p>
        {/* Same destination as the button, so only one of them is shown. */}
        {onOpenList ? (
          <Button size="sm" variant="outline" onClick={onOpenList}>
            記事一覧を開く
          </Button>
        ) : (
          <a className={ACTION_LINK_CLASS} href="/edit">
            記事一覧へ戻る
          </a>
        )}
      </div>
    );
  }

  return (
    <div
      role="alert"
      className="flex w-full flex-col gap-3 rounded-md border border-destructive/40 p-3"
    >
      <p className={FIELD_ERROR_CLASS}>
        この記事はリモートで見つかりません。端末内の未同期の変更を保持したまま自動保存を停止しています。
      </p>
      {articleType !== "page" ? (
        <div className="flex flex-col items-start gap-2">
          <label className={FIELD_LABEL_CLASS} htmlFor={slugInputId}>
            再作成する slug
          </label>
          <input
            id={slugInputId}
            aria-label="再作成する slug"
            value={recreateSlug}
            onChange={(event) => onChangeRecreateSlug(event.target.value)}
            className={`${FIELD_CLASS} font-mono`}
          />
          <p className={FIELD_HINT_CLASS}>
            端末内の未同期の変更を引き継いで、新しい記事として作り直します。
          </p>
          <Button size="sm" variant="default" disabled={recreating} onClick={onRecreate}>
            新しい記事として再作成
          </Button>
        </div>
      ) : (
        <p className="text-sm text-foreground">
          固定ページは新規作成できないため、必要な内容を控えてから破棄してください。
        </p>
      )}
      <div className="flex flex-col items-start gap-2">
        <p className={FIELD_HINT_CLASS}>端末内の未同期の変更を削除します。元に戻せません。</p>
        <Button
          size="sm"
          variant="destructive"
          // A recreation in flight would still save these edits after a discard.
          disabled={recreating}
          onClick={() => {
            // The edits exist nowhere else once discarded.
            if (
              window.confirm("端末内の未同期の変更を破棄します。元に戻せません。よろしいですか？")
            ) {
              onDiscardLocal();
            }
          }}
        >
          端末内の未同期の変更を破棄
        </Button>
      </div>
      {recreateError && <p className={FIELD_ERROR_CLASS}>{recreateError}</p>}
    </div>
  );
}
