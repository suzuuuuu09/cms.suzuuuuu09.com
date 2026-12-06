import { type CmsRpcClient, createCmsRpcClient } from "@cms/api-contract/client";
import type { ArticleSummary, ArticleType } from "@cms/api-contract/schemas";
import { Menu, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ArticleEditor } from "@/components/article-editor";
import { ArticleList } from "@/components/article-list";
import { NewArticleDialog } from "@/components/new-article-dialog";
import { ResponsivePane, usePane } from "@/components/responsive-pane";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { listAllArticles } from "@/lib/list-all-articles";
import { listUnsyncedArticleIds, type RemoteArticle } from "@/lib/unsynced-changes";

type OpenArticle =
  | { status: "none" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; id: string; type: ArticleType; title: string; remote: RemoteArticle };

function readArticleIdFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get("id");
}

function openArticlePage(articleId: string) {
  window.location.href = `/edit?id=${encodeURIComponent(articleId)}`;
}

export default function EditPage() {
  const [articles, setArticles] = useState<ArticleSummary[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [unsyncedIds, setUnsyncedIds] = useState<Set<string>>(new Set());
  const [openArticle, setOpenArticle] = useState<OpenArticle>({ status: "none" });
  const [backlinks, setBacklinks] = useState<{
    articles: ArticleSummary[] | null;
    failed: boolean;
  }>({ articles: null, failed: false });
  const navPane = usePane("cms.pane.nav");

  // Created after mount, not during render: the page is server-rendered, and a
  // client-only value in the first render would not match the server HTML.
  const [client, setClient] = useState<CmsRpcClient | null>(null);

  useEffect(() => {
    // Wrapped because the Hono client is a callable Proxy: passed directly,
    // React would treat it as a state updater and store its return value.
    setClient(() => createCmsRpcClient(window.location.origin));
  }, []);

  useEffect(() => {
    if (!client) {
      return;
    }

    // An empty list alone looks like "no articles", so the reason is shown.
    void listAllArticles(client)
      .then(setArticles)
      .catch((error: unknown) =>
        setListError(error instanceof Error ? error.message : String(error)),
      );

    void listUnsyncedArticleIds()
      .then((ids) => setUnsyncedIds(new Set(ids)))
      .catch(() => {});

    const id = readArticleIdFromUrl();
    if (!id) {
      return;
    }

    setOpenArticle({ status: "loading" });
    const articleUnavailable = () =>
      setOpenArticle({ status: "error", message: "記事を取得できません。" });

    void (async () => {
      const res = await client.api.articles.item.$get({ query: { id } });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        setOpenArticle({
          status: "error",
          message: err?.error?.message ?? "記事を取得できません。",
        });
        return;
      }
      const doc = (await res.json()).data;
      setOpenArticle({
        status: "ready",
        id: doc.id,
        type: doc.type,
        title: doc.title,
        remote: { body: doc.body, frontmatterRaw: doc.frontmatterRaw, revision: doc.revision },
      });
    })().catch(articleUnavailable);

    // Separate from the article itself so a failed lookup never blocks editing.
    void (async () => {
      const res = await client.api.articles.backlinks.$get({ query: { id } });
      if (!res.ok) {
        throw new Error(`Backlinks request failed with ${res.status}`);
      }
      setBacklinks({ articles: (await res.json()).data, failed: false });
    })().catch(() => setBacklinks({ articles: null, failed: true }));
  }, [client]);

  const handleUnsyncedChange = useCallback((articleId: string, hasUnsyncedChange: boolean) => {
    setUnsyncedIds((previous) => {
      const next = new Set(previous);
      if (hasUnsyncedChange) {
        next.add(articleId);
      } else {
        next.delete(articleId);
      }
      return next;
    });
  }, []);

  const currentId = openArticle.status === "ready" ? openArticle.id : null;

  return (
    <div className="flex h-dvh">
      {/* PC: left pane. Narrower screens: the same list as a drawer over the body (ADR-043). */}
      <ResponsivePane
        pane={navPane}
        side="left"
        label="記事一覧"
        className="w-72 overflow-y-auto border-r border-border"
      >
        {/* The pane is an aside or a dialog, so the navigation landmark is kept inside it. */}
        <nav aria-label="記事一覧" className="flex flex-col">
          <div className="flex items-center gap-1 border-b border-border px-4 py-2">
            <span className="mr-auto text-sm font-semibold">記事</span>
            {client && <NewArticleDialog client={client} onCreated={openArticlePage} />}
            <Button
              variant="ghost"
              size="icon"
              className="lg:hidden"
              onClick={() => navPane.setOpen(false)}
              aria-label="記事一覧を閉じる"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
          {listError && (
            <p role="alert" className="px-4 py-2 text-sm text-destructive">
              記事一覧を取得できません（{listError}）。
              {/* /__dev/login exists only on the dev server. */}
              {import.meta.env.DEV && (
                <a className="underline" href="/__dev/login">
                  再ログイン
                </a>
              )}
            </p>
          )}
          <ArticleList
            articles={articles}
            currentId={currentId}
            currentType={openArticle.status === "ready" ? openArticle.type : null}
            unsyncedIds={unsyncedIds}
          />
        </nav>
      </ResponsivePane>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b border-border px-2 py-1">
          <Button
            variant="ghost"
            size="icon"
            onClick={navPane.toggle}
            aria-expanded={navPane.open}
            aria-label="記事一覧を開閉"
          >
            <Menu className="h-4 w-4" />
          </Button>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            {openArticle.status === "ready" ? openArticle.title || "（無題）" : "記事を選択"}
          </span>
          <ThemeToggle />
        </header>

        <div className="min-h-0 flex-1">
          {openArticle.status === "none" && (
            <div className="flex flex-col items-start gap-2 p-4 text-sm text-muted-foreground">
              <p>記事一覧から記事を選んでください。</p>
              {/* On a phone the list is a closed drawer, so the hint alone leads nowhere. */}
              <Button
                variant="outline"
                size="sm"
                className="lg:hidden"
                onClick={() => navPane.setOpen(true)}
              >
                記事一覧を開く
              </Button>
            </div>
          )}
          {openArticle.status === "loading" && (
            <p className="p-4 text-sm text-muted-foreground">読み込み中…</p>
          )}
          {openArticle.status === "error" && (
            <p role="alert" className="p-4 text-sm text-destructive">
              {openArticle.message}
            </p>
          )}
          {openArticle.status === "ready" && (
            <ArticleEditor
              key={openArticle.id}
              articleId={openArticle.id}
              articleType={openArticle.type}
              remote={openArticle.remote}
              articles={articles}
              backlinks={backlinks}
              onUnsyncedChange={handleUnsyncedChange}
            />
          )}
        </div>
      </main>
    </div>
  );
}
