import type { ArticleType } from "@cms/api-contract/schemas";
import { Button } from "@/components/ui/button";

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
  if (!hasUnsyncedChange) {
    return (
      <div role="alert" className="flex w-full flex-wrap items-center gap-2 text-destructive">
        <span>この記事はリモートで見つかりません（削除または移動されました）。</span>
        <a className="underline text-foreground" href="/edit">
          記事一覧へ戻る
        </a>
        {onOpenList && (
          <Button size="sm" variant="outline" className="h-6 text-foreground" onClick={onOpenList}>
            記事一覧を開く
          </Button>
        )}
      </div>
    );
  }

  return (
    <div role="alert" className="flex w-full flex-wrap items-center gap-2 text-destructive">
      <span>
        この記事はリモートで見つかりません。端末内の未同期の変更を保持したまま自動保存を停止しています。
      </span>
      {articleType !== "page" ? (
        <>
          <input
            aria-label="再作成する slug"
            value={recreateSlug}
            onChange={(event) => onChangeRecreateSlug(event.target.value)}
            className="h-6 rounded border border-input bg-background px-2 font-mono text-xs text-foreground"
          />
          <span className="text-foreground">
            端末内の未同期の変更を引き継いで、新しい記事として作り直します。
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-6 text-foreground"
            disabled={recreating}
            onClick={onRecreate}
          >
            新しい記事として再作成
          </Button>
        </>
      ) : (
        <span>固定ページは新規作成できないため、必要な内容を控えてから破棄してください。</span>
      )}
      <span className="text-foreground">端末内の未同期の変更を削除します。元に戻せません。</span>
      <Button
        size="sm"
        variant="outline"
        className="h-6 text-foreground"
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
      {recreateError && <span>{recreateError}</span>}
    </div>
  );
}
