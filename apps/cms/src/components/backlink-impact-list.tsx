import type { ArticleSummary } from "@cms/api-contract/schemas";

/** Backlinks loaded for a confirm dialog: ready with the list, or why it could not be read. */
export type BacklinkPreparation =
  | { kind: "ready"; backlinks: ArticleSummary[] }
  | { kind: "error"; message: string };

interface BacklinkImpactListProps {
  backlinks: ArticleSummary[];
}

/** The articles affected by unpublishing or deleting this one (ADR-082). */
export function BacklinkImpactList({ backlinks }: BacklinkImpactListProps) {
  if (backlinks.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">この記事を参照している記事はありません。</p>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <h3 className="text-sm font-semibold">この記事を参照している記事（{backlinks.length}件）</h3>
      <ul className="list-disc pl-5 text-sm">
        {backlinks.map((article) => (
          <li key={article.id}>
            <span>{article.title || "（無題）"}</span>{" "}
            <code className="text-xs text-muted-foreground">{article.id}</code>
          </li>
        ))}
      </ul>
    </div>
  );
}
