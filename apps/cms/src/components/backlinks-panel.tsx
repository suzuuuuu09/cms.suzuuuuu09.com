import type { ArticleSummary } from "@cms/api-contract/schemas";
import { Button } from "@/components/ui/button";

interface BacklinksPanelProps {
  /** null while loading or when the lookup failed. */
  backlinks: ArticleSummary[] | null;
  failed: boolean;
  /** Re-runs the lookup; omitted leaves a failed read without a way back. */
  onRetry?: () => void;
}

export function BacklinksPanel({ backlinks, failed, onRetry }: BacklinksPanelProps) {
  if (failed) {
    return (
      <div className="flex flex-wrap items-center gap-2 p-4">
        <p role="alert" className="text-sm text-destructive">
          バックリンクを取得できませんでした。
        </p>
        {onRetry && (
          <Button size="sm" variant="outline" className="h-6" onClick={onRetry}>
            再読み込み
          </Button>
        )}
      </div>
    );
  }
  if (!backlinks) {
    return <p className="p-4 text-sm text-muted-foreground">読み込み中…</p>;
  }
  if (backlinks.length === 0) {
    return (
      <p className="p-4 text-sm text-muted-foreground">この記事を参照している記事はありません。</p>
    );
  }

  return (
    <ul className="flex flex-col py-2 text-sm">
      {backlinks.map((article) => (
        <li key={article.id}>
          {/* An anchor, so globals.css's coarse-pointer rule for buttons does not cover it. */}
          <a
            href={`/edit?id=${encodeURIComponent(article.id)}`}
            className="flex flex-col gap-0.5 px-4 py-1.5 hover:bg-muted pointer-coarse:min-h-11 pointer-coarse:justify-center"
          >
            <span className="truncate">{article.title || "（無題）"}</span>
            <code className="truncate text-xs text-muted-foreground">{article.id}</code>
          </a>
        </li>
      ))}
    </ul>
  );
}
