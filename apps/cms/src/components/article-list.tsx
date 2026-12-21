import {
  type ArticleFilter,
  type ArticleStatus,
  type ArticleSummary,
  type ArticleType,
  articleStatusSchema,
  articleTypeSchema,
  compareByRecentUpdate,
  matchesArticleFilter,
} from "@cms/api-contract/schemas";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SlidingTabBar } from "@/components/ui/sliding-tab-bar";
import { cn } from "@/lib/utils";
import { ApiErrorText } from "@/components/api-error-text";
import {
  DEPLOY_STATUS_UNKNOWN_REASON,
  describeThrownErrorParts,
  type ApiErrorDisplayParts,
} from "@/lib/api-error-display";
import {
  getDeployStatusSnapshot,
  subscribeDeployStatuses,
  type RecentDeployStatus,
} from "@/lib/deploy-status-store";

// Assets join this list with R-07 (Phase 4); an entry that does nothing yet is left out.
const TYPE_TABS: ReadonlyArray<{ type: ArticleType; label: string }> = [
  { type: "blog", label: "ブログ" },
  { type: "product", label: "作品" },
  { type: "page", label: "固定ページ" },
];

const STATUS_OPTIONS: ReadonlyArray<{ status: ArticleStatus; label: string }> = [
  { status: "draft", label: "下書き" },
  { status: "published", label: "公開済み" },
  { status: "unpublished", label: "非公開" },
];

// Runs beside the title so a row's publication state reads at a glance (ADR-082).
// Plain words rather than filled pills (ADR-105): a pill on every row made
// the list read as a dashboard. Only the published state is set in ink.
const STATUS_LABELS: Record<ArticleStatus, { label: string; className: string }> = {
  draft: { label: "下書き", className: "text-muted-foreground" },
  // The glossary term, matching the status filter above, not a second wording.
  published: { label: "公開済み", className: "font-medium text-foreground" },
  unpublished: { label: "非公開", className: "text-muted-foreground" },
};

const SORT_ORDERS = {
  "updated-desc": {
    label: "更新が新しい順",
    compare: compareByRecentUpdate,
  },
  "updated-asc": {
    label: "更新が古い順",
    compare: (a: ArticleSummary, b: ArticleSummary) => compareByRecentUpdate(b, a),
  },
  title: {
    label: "タイトル順",
    compare: (a: ArticleSummary, b: ArticleSummary) => a.title.localeCompare(b.title, "ja"),
  },
} as const;
type SortOrder = keyof typeof SORT_ORDERS;

function isSortOrder(value: string | null): value is SortOrder {
  // Not `in`: that would also accept inherited names such as "toString".
  return value !== null && Object.keys(SORT_ORDERS).includes(value);
}

interface ListView extends ArticleFilter {
  type: ArticleType;
  query: string;
  sort: SortOrder;
  /** Removed articles instead of live ones (ADR-061); status and tag do not apply to them. */
  removed: boolean;
}

const DEFAULT_VIEW: ListView = {
  type: "blog",
  query: "",
  sort: "updated-desc",
  removed: false,
};

// Shares the status select: it is the one place that already says which articles are shown.
const REMOVED_OPTION = "removed";

// The list's conditions live in the URL because opening an article is a full
// page load; anywhere else they would be gone by the time the article opens.
const VIEW_PARAMS = ["type", "q", "status", "tag", "sort", "removed"] as const;

function readView(search: string): ListView {
  const params = new URLSearchParams(search);
  const sort = params.get("sort");

  return {
    type: articleTypeSchema.safeParse(params.get("type")).data ?? DEFAULT_VIEW.type,
    query: params.get("q") ?? "",
    status: articleStatusSchema.safeParse(params.get("status")).data,
    tag: params.get("tag") || undefined,
    sort: isSortOrder(sort) ? sort : DEFAULT_VIEW.sort,
    removed: params.get("removed") === "1",
  };
}

function writeView(params: URLSearchParams, view: ListView): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const key of VIEW_PARAMS) {
    next.delete(key);
  }

  if (view.type !== DEFAULT_VIEW.type) next.set("type", view.type);
  if (view.query) next.set("q", view.query);
  if (view.status) next.set("status", view.status);
  if (view.tag) next.set("tag", view.tag);
  if (view.sort !== DEFAULT_VIEW.sort) next.set("sort", view.sort);
  if (view.removed) next.set("removed", "1");

  return next;
}

function articleHref(view: ListView, articleId: string): string {
  const params = writeView(new URLSearchParams({ id: articleId }), view);
  return `/edit?${params}`;
}

function formatUpdatedAt(iso: string): string {
  return new Date(iso).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short" });
}

// The recent deploy result rides beside the publication state (ADR-086
// Decision 4), in the same four states ADR-083 settled on: checking,
// success, failure with a link to the run, or unknown when GitHub's state
// could not be read.
function deployLabel(deploy: RecentDeployStatus): { label: string; failed: boolean } {
  const status = deploy.status?.status;
  if (status === undefined || status === "pending") {
    return { label: "デプロイ中", failed: false };
  }
  if (status === "success") {
    return { label: "デプロイ成功", failed: false };
  }
  if (status === "failure") {
    return { label: "デプロイ失敗", failed: true };
  }
  return { label: "デプロイ状態不明", failed: false };
}

// Entrance delays for the first rows when the list arrives or the type tab
// changes: shrinking steps, so the whole stagger stays near 100ms.
const LIST_ENTER_DELAYS = [0, 30, 55, 75, 90, 100, 110, 115];
// Longer than the last delayed row takes to finish.
const LIST_ENTER_WINDOW_MS = 600;

// Fixed pages are never unpublished (only collection articles are, see GLOSSARY.md).
function statusOptionsFor(type: ArticleType) {
  return type === "page"
    ? STATUS_OPTIONS.filter((option) => option.status !== "unpublished")
    : STATUS_OPTIONS;
}

interface ArticleListProps {
  articles: ArticleSummary[];
  currentId: string | null;
  currentType: ArticleType | null;
  unsyncedIds: ReadonlySet<string>;
  /** True while the list itself is still being fetched, so loading is not shown as empty. */
  loading?: boolean;
  /** Fetched only when the removed filter is chosen: it reads every history ref. */
  loadRemovedArticles?: () => Promise<ArticleSummary[]>;
}

export function ArticleList({
  articles,
  currentId,
  currentType,
  unsyncedIds,
  loading = false,
  loadRemovedArticles,
}: ArticleListProps) {
  // Recent deploy results from this tab's publishes (ADR-086 Decision 4);
  // the store replaces its snapshot on every poll outcome.
  const deploySnapshot = useSyncExternalStore(
    subscribeDeployStatuses,
    getDeployStatusSnapshot,
    getDeployStatusSnapshot,
  );
  // null until the URL is read after mount: the page is server-rendered, and
  // reading the URL during render would not match the server HTML.
  const [loadedView, setLoadedView] = useState<ListView | null>(null);
  // Whether the page was opened with an article in the URL. The article's
  // document can arrive after the list, so currentId alone would miss that
  // case when the first list paints.
  const openedWithArticleRef = useRef(false);

  useEffect(() => {
    openedWithArticleRef.current = new URLSearchParams(window.location.search).has("id");
    setLoadedView(readView(window.location.search));
  }, []);

  // The open article arrives after the list, so follow it once known to keep
  // it visible and highlighted.
  useEffect(() => {
    if (currentType) {
      setLoadedView((previous) => ({ ...(previous ?? DEFAULT_VIEW), type: currentType }));
    }
  }, [currentType]);

  useEffect(() => {
    if (!loadedView) {
      return;
    }

    const params = writeView(new URLSearchParams(window.location.search), loadedView);
    const query = params.toString();
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${query ? `?${query}` : ""}`,
    );
  }, [loadedView]);

  const storedView = loadedView ?? DEFAULT_VIEW;
  const [removedArticles, setRemovedArticles] = useState<ArticleSummary[] | null>(null);
  const [removedError, setRemovedError] = useState<ApiErrorDisplayParts | null>(null);
  // Bumped by the retry button: after a failure removedArticles is still
  // null, so setting it again would not retrigger the fetch effect.
  const [removedReloadKey, setRemovedReloadKey] = useState(0);
  const showRemoved = storedView.removed && loadRemovedArticles !== undefined;

  useEffect(() => {
    if (!showRemoved || removedArticles !== null) {
      return;
    }
    let cancelled = false;
    setRemovedError(null);
    loadRemovedArticles()
      .then((items) => !cancelled && setRemovedArticles(items))
      .catch((error: unknown) => {
        if (!cancelled) {
          setRemovedError(describeThrownErrorParts(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [showRemoved, removedArticles, loadRemovedArticles, removedReloadKey]);

  const sourceArticles = showRemoved ? (removedArticles ?? []) : articles;
  const articlesOfType = sourceArticles.filter((article) => article.type === storedView.type);
  const tagOptions = [...new Set(articlesOfType.flatMap((article) => article.tags))].sort();

  // A tag or status from the address or from another kind of article may not
  // exist in this tab; applied anyway, it would empty the list while the
  // selects showed "all", with nothing on screen saying why.
  const statusFits = statusOptionsFor(storedView.type).some(
    (option) => option.status === storedView.status,
  );
  const tagFits = storedView.tag !== undefined && tagOptions.includes(storedView.tag);
  const view: ListView = {
    ...storedView,
    removed: showRemoved,
    status: statusFits && !showRemoved ? storedView.status : undefined,
    tag: tagFits && !showRemoved ? storedView.tag : undefined,
  };

  const update = (change: Partial<ListView>) => setLoadedView({ ...view, ...change });

  const visibleArticles = sourceArticles
    .filter((article) => matchesArticleFilter(article, view))
    .sort(SORT_ORDERS[view.sort].compare);

  // Rows rise in only when the list first arrives and when the type tab
  // changes. The class is lent out briefly, so rows mounted later by search,
  // filters, sorting or sync updates appear at once.
  const [entrance, setEntrance] = useState<{ fadeOnly: boolean } | null>(null);
  const firstEntranceDoneRef = useRef(false);

  useEffect(() => {
    if (!entrance) {
      return;
    }
    const timer = setTimeout(() => setEntrance(null), LIST_ENTER_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [entrance]);

  // A layout effect, so the rows are not painted once before they enter. With
  // an article open they only fade: that page load happens many times a day.
  useLayoutEffect(() => {
    if (firstEntranceDoneRef.current || loading || sourceArticles.length === 0) {
      return;
    }
    firstEntranceDoneRef.current = true;
    setEntrance({ fadeOnly: currentId !== null || openedWithArticleRef.current });
  }, [loading, sourceArticles.length, currentId]);

  const selectClass =
    "h-9 min-w-0 rounded-lg border border-transparent bg-muted/70 px-3 text-sm text-foreground placeholder:text-muted-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <>
      <SlidingTabBar
        ariaLabel="種別"
        tabs={TYPE_TABS.map(({ type, label }) => ({ value: type, label }))}
        value={view.type}
        onChange={(type) => {
          update({ type: type as ArticleType });
          setEntrance({ fadeOnly: false });
        }}
        containerClassName="border-b border-border/60 px-2"
        innerClassName="gap-1"
      />

      <div className="flex flex-col gap-2 px-3 py-3">
        <input
          type="search"
          aria-label="記事を検索"
          placeholder="タイトル・スラッグ・IDで検索"
          value={view.query}
          onChange={(event) => update({ query: event.target.value })}
          className="h-9 rounded-full border border-transparent bg-muted/70 px-4 text-sm text-foreground placeholder:text-muted-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        {/* Two per row: three side by side in the 288px pane cut every label short. */}
        <div className="grid grid-cols-2 gap-1">
          <select
            aria-label="公開状態"
            value={view.removed ? REMOVED_OPTION : (view.status ?? "")}
            onChange={(event) =>
              update({
                removed: event.target.value === REMOVED_OPTION,
                status: articleStatusSchema.safeParse(event.target.value).data,
              })
            }
            className={selectClass}
          >
            <option value="">すべての状態</option>
            {statusOptionsFor(view.type).map(({ status, label }) => (
              <option key={status} value={status}>
                {label}
              </option>
            ))}
            {loadRemovedArticles && <option value={REMOVED_OPTION}>破棄・削除済み</option>}
          </select>
          <select
            aria-label="タグ"
            disabled={view.removed}
            value={view.tag ?? ""}
            onChange={(event) => update({ tag: event.target.value || undefined })}
            className={selectClass}
          >
            <option value="">すべてのタグ</option>
            {tagOptions.map((tag) => (
              <option key={tag} value={tag}>
                {tag}
              </option>
            ))}
          </select>
          <select
            aria-label="並び替え"
            value={view.sort}
            onChange={(event) => {
              const sort = event.target.value;
              if (isSortOrder(sort)) {
                update({ sort });
              }
            }}
            className={`${selectClass} col-span-2`}
          >
            {Object.entries(SORT_ORDERS).map(([order, { label }]) => (
              <option key={order} value={order}>
                {label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {view.removed && removedError && (
        <div className="flex flex-wrap items-center gap-2 px-4 py-2">
          <p role="alert" className="text-sm text-destructive">
            破棄・削除済みの記事を取得できませんでした。
            <ApiErrorText parts={removedError} />
          </p>
          <Button
            size="sm"
            variant="outline"
            className="h-6"
            onClick={() => {
              setRemovedError(null);
              setRemovedReloadKey((key) => key + 1);
            }}
          >
            再読み込み
          </Button>
        </div>
      )}
      {view.removed && removedArticles === null && !removedError && (
        <p className="px-4 py-6 text-sm text-muted-foreground">読み込み中…</p>
      )}
      {view.removed && removedArticles !== null && articlesOfType.length === 0 && (
        <p className="px-4 py-6 text-sm text-muted-foreground">
          この種別の破棄・削除済みの記事はありません。
        </p>
      )}

      {!view.removed && loading && articlesOfType.length === 0 && (
        <p role="status" className="px-4 py-6 text-sm text-muted-foreground">
          読み込み中…
        </p>
      )}
      {!view.removed && !loading && articlesOfType.length === 0 && (
        <p className="px-4 py-6 text-sm text-muted-foreground">この種別の記事はありません。</p>
      )}

      {articlesOfType.length > 0 && visibleArticles.length === 0 && (
        <div className="flex flex-col items-start gap-2 px-4 py-6">
          <p className="text-sm text-muted-foreground">条件に合う記事はありません。</p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => update({ query: "", status: undefined, tag: undefined, removed: false })}
          >
            絞り込みをクリア
          </Button>
        </div>
      )}

      <ul className="flex flex-col gap-0.5 px-2 pb-4">
        {visibleArticles.map((article, index) => {
          const staggerDelay =
            entrance && !entrance.fadeOnly ? LIST_ENTER_DELAYS[index] : undefined;
          const deploy = view.removed ? undefined : deploySnapshot.get(article.id);
          const deployState = deploy ? deployLabel(deploy) : null;
          // Only a failure carries a run to link to; `unknown` stops
          // polling without one (ADR-083), so its rows get no link.
          const runUrl = deploy?.status?.status === "failure" ? deploy.status.runUrl : null;
          const deployUnknown = deploy?.status?.status === "unknown";
          return (
            <li
              key={article.id}
              className={cn(
                "flex items-start",
                entrance?.fadeOnly && "list-row-fade",
                staggerDelay !== undefined && "list-row-enter",
              )}
              style={
                staggerDelay !== undefined ? { animationDelay: `${staggerDelay}ms` } : undefined
              }
            >
              <a
                href={articleHref(view, article.id)}
                aria-current={article.id === currentId ? "page" : undefined}
                className="flex min-w-0 flex-1 flex-col gap-1 rounded-md px-3 py-2.5 transition-colors duration-200 not-aria-[current=page]:hover:bg-accent/50 aria-[current=page]:bg-accent"
              >
                <span
                  className={`text-[15px] leading-snug line-clamp-2 wrap-anywhere ${
                    article.id === currentId
                      ? "font-medium text-accent-foreground"
                      : "text-foreground"
                  }`}
                >
                  {article.title || "（無題）"}
                </span>
                {/* Shown above the title, whose length varies, so the state is at the
                    same spot in every row; the title still comes first when read aloud. */}
                <span className="order-first flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground empty:hidden">
                  {/* Removed articles carry no main state, so their rows get no publication state. */}
                  {!view.removed && (
                    // The widest label's width, so the states after it line up too.
                    <span className={cn("min-w-12", STATUS_LABELS[article.status].className)}>
                      {STATUS_LABELS[article.status].label}
                    </span>
                  )}
                  {/* A draft is always being edited, so only an edit to a released article is worth flagging. */}
                  {article.status !== "draft" && article.hasDraft && <span>編集中</span>}
                  {unsyncedIds.has(article.id) && (
                    <span className="inline-flex items-center gap-1">
                      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warning" />
                      未同期
                    </span>
                  )}
                  {/* A failed deploy keeps the filled red mark: it is the one state that asks for action,
                      and red text alone falls under 4.5:1 on the open row's fill. */}
                  {deployState &&
                    (deployState.failed ? (
                      <Badge variant="destructive">{deployState.label}</Badge>
                    ) : (
                      <span>{deployState.label}</span>
                    ))}
                </span>
                <span className="flex items-center gap-2 text-xs tabular-nums text-muted-foreground">
                  <code className="min-w-0 flex-1 truncate" title={article.id}>
                    {article.id}
                  </code>
                  <span className="shrink-0">
                    <span className="sr-only">更新 </span>
                    {formatUpdatedAt(article.updatedAt)}
                  </span>
                </span>
                {deployUnknown && (
                  <span className="text-xs text-muted-foreground">
                    {DEPLOY_STATUS_UNKNOWN_REASON}
                  </span>
                )}
              </a>
              {/* Outside the row link: an anchor inside an anchor would not nest. */}
              {runUrl && (
                <a
                  href={runUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="shrink-0 px-2 py-2 text-xs underline"
                >
                  GitHub の実行を見る
                </a>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
