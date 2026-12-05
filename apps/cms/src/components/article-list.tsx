import type { ArticleSummary, ArticleType } from "@cms/api-contract/schemas";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

// Assets join this list with R-07 (Phase 4); an entry that does nothing yet is left out.
const TYPE_TABS: ReadonlyArray<{ type: ArticleType; label: string }> = [
  { type: "blog", label: "ブログ" },
  { type: "product", label: "作品" },
  { type: "page", label: "固定ページ" },
];

interface ArticleListProps {
  articles: ArticleSummary[];
  currentId: string | null;
  currentType: ArticleType | null;
  unsyncedIds: ReadonlySet<string>;
}

export function ArticleList({ articles, currentId, currentType, unsyncedIds }: ArticleListProps) {
  const [selectedType, setSelectedType] = useState<ArticleType>("blog");

  // The open article arrives after the list, so follow it once known to keep
  // it visible and highlighted.
  useEffect(() => {
    if (currentType) {
      setSelectedType(currentType);
    }
  }, [currentType]);

  return (
    <>
      <div role="group" aria-label="種別" className="flex gap-1 border-b border-border px-2 py-1">
        {TYPE_TABS.map(({ type, label }) => (
          <Button
            key={type}
            size="sm"
            variant={selectedType === type ? "secondary" : "ghost"}
            aria-pressed={selectedType === type}
            onClick={() => setSelectedType(type)}
          >
            {label}
          </Button>
        ))}
      </div>

      <ul className="flex flex-col">
        {articles
          .filter((article) => article.type === selectedType)
          .map((article) => (
            <li key={article.id}>
              <a
                href={`/edit?id=${encodeURIComponent(article.id)}`}
                aria-current={article.id === currentId ? "page" : undefined}
                className="flex flex-col gap-1 px-4 py-2 text-sm hover:bg-muted aria-[current=page]:bg-muted"
              >
                <span className="font-medium">{article.title || "（無題）"}</span>
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  <code>{article.id}</code>
                  {unsyncedIds.has(article.id) && <Badge variant="secondary">未同期</Badge>}
                </span>
              </a>
            </li>
          ))}
      </ul>
    </>
  );
}
