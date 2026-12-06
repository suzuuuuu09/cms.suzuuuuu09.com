import { AtomicCodeMirrorEditor, type AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import "@atomic-editor/editor/styles.css";
import type { ArticleSummary, ArticleType } from "@cms/api-contract/schemas";
import { X } from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { BacklinksPanel } from "@/components/backlinks-panel";
import { FrontmatterPanel } from "@/components/frontmatter-panel";
import { MarkdownToolbar } from "@/components/markdown-toolbar";
import { OutlinePanel, useOutline } from "@/components/outline-panel";
import { ResponsivePane, usePane } from "@/components/responsive-pane";
import {
  DocumentCountLong,
  DocumentCountShort,
  useDocumentCount,
} from "@/components/text-count-status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  type ArticleContent,
  differsFromRemote,
  loadUnsyncedChange,
  type RemoteArticle,
  type ResumedArticle,
  recordEdit,
  resumeArticle,
} from "@/lib/unsynced-changes";
import { articleReferenceCompletion } from "@/lib/article-reference-completion";
import { hardBreakMarks } from "@/lib/hard-break-marks";
import { hardBreakKeymap } from "@/lib/markdown-commands";

// ADR-039: save to the device 500 ms after typing stops.
export const LOCAL_SAVE_DELAY_MS = 500;

const SIDE_TABS = [
  { tab: "frontmatter", label: "Frontmatter" },
  { tab: "outline", label: "アウトライン" },
  { tab: "backlinks", label: "バックリンク" },
] as const;
type SideTab = (typeof SIDE_TABS)[number]["tab"];

interface ArticleEditorProps {
  articleId: string;
  articleType: ArticleType;
  remote: RemoteArticle;
  /** Other articles, for `[[` completion and tag suggestions. */
  articles?: ArticleSummary[];
  backlinks?: { articles: ArticleSummary[] | null; failed: boolean };
  onUnsyncedChange?: (articleId: string, hasUnsyncedChange: boolean) => void;
  editorHandleRef?: RefObject<AtomicCodeMirrorEditorHandle | null>;
}

export function ArticleEditor({
  articleId,
  articleType,
  remote,
  articles = [],
  backlinks = { articles: null, failed: false },
  onUnsyncedChange,
  editorHandleRef,
}: ArticleEditorProps) {
  const [resumed, setResumed] = useState<ResumedArticle | null>(null);
  const [frontmatterRaw, setFrontmatterRaw] = useState("");
  const sidePane = usePane("cms.pane.frontmatter");
  // The editor owns the body text, so the latest of both halves is kept here
  // for whichever half changes next to save them together.
  const latestContent = useRef<ArticleContent>({ body: "", frontmatterRaw: "" });
  const [hasUnsyncedChange, setHasUnsyncedChange] = useState(false);
  const [storageProblem, setStorageProblem] = useState<"load" | "save" | null>(null);
  const { count, extension: countExtension } = useDocumentCount(resumed?.body ?? "");

  const ownEditorHandleRef = useRef<AtomicCodeMirrorEditorHandle | null>(null);
  const handleRef = editorHandleRef ?? ownEditorHandleRef;
  const outline = useOutline();
  const [sideTab, setSideTab] = useState<SideTab>("frontmatter");

  // Read through a ref: the editor keeps its extensions from mount, while the
  // list arrives later and changes when other articles are created.
  const otherArticles = useRef<ArticleSummary[]>([]);
  otherArticles.current = articles.filter((article) => article.id !== articleId);
  const referenceCompletion = useMemo(
    () => articleReferenceCompletion(() => otherArticles.current),
    [],
  );

  const tagSuggestions = useMemo(
    () =>
      [
        ...new Set(
          articles.filter((article) => article.type === articleType).flatMap((a) => a.tags),
        ),
      ].sort(),
    [articles, articleType],
  );

  const editorExtensions = useMemo(
    () => [countExtension, outline.extension, hardBreakKeymap, hardBreakMarks, referenceCompletion],
    [countExtension, outline.extension, referenceCompletion],
  );

  useEffect(() => {
    let cancelled = false;
    setResumed(null);

    // Private windows and blocked site data reject IndexedDB. The remote body
    // is already in hand, so the article stays editable instead of waiting.
    const loadLocal = loadUnsyncedChange(articleId).catch(() => {
      if (!cancelled) {
        setStorageProblem("load");
      }
      return undefined;
    });

    void loadLocal.then((local) => {
      if (cancelled) {
        return;
      }
      const next = resumeArticle(remote, local);
      latestContent.current = { body: next.body, frontmatterRaw: next.frontmatterRaw };
      setResumed(next);
      setFrontmatterRaw(next.frontmatterRaw);
      setHasUnsyncedChange(next.hasUnsyncedChange);
    });

    return () => {
      cancelled = true;
    };
  }, [articleId, remote]);

  // The pending edit carries its own article and base so that a flush running
  // after switching articles (effect cleanup sees the new props) still saves
  // the text under the article it was typed into.
  const pendingEdit = useRef<{
    articleId: string;
    content: ArticleContent;
    remote: RemoteArticle;
    baseRevision: string;
  } | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const flushRef = useRef<() => void>(() => {});
  flushRef.current = () => {
    clearTimeout(saveTimer.current);
    const edit = pendingEdit.current;
    if (!edit) {
      return;
    }
    pendingEdit.current = null;

    recordEdit(edit.articleId, edit.content, edit.remote, edit.baseRevision).then(
      () => setStorageProblem((problem) => (problem === "save" ? null : problem)),
      () => {
        // Put the edit back unless newer text replaced it, so the next flush
        // (typing, hiding the page) retries instead of losing it silently.
        pendingEdit.current ??= edit;
        setStorageProblem("save");
      },
    );
  };

  useEffect(() => {
    // Mobile browsers may discard a hidden tab without further events, so this
    // is the last reliable moment to keep what was typed.
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden") {
        flushRef.current();
      }
    };
    const flush = () => flushRef.current();

    document.addEventListener("visibilitychange", flushWhenHidden);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", flushWhenHidden);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  const handleContentChange = (change: Partial<ArticleContent>) => {
    if (!resumed) {
      return;
    }
    const content = { ...latestContent.current, ...change };
    latestContent.current = content;
    pendingEdit.current = { articleId, content, remote, baseRevision: resumed.baseRevision };
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => flushRef.current(), LOCAL_SAVE_DELAY_MS);

    const unsynced = differsFromRemote(content, remote);
    if (unsynced !== hasUnsyncedChange) {
      setHasUnsyncedChange(unsynced);
      onUnsyncedChange?.(articleId, unsynced);
    }
  };

  if (!resumed) {
    return <div className="p-4 text-sm text-muted-foreground">読み込み中…</div>;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs">
        <Badge variant={hasUnsyncedChange ? "secondary" : "outline"}>
          {hasUnsyncedChange ? "未同期の変更あり" : "リモートと一致"}
        </Badge>
        {/* Phone keeps the bottom edge for the keyboard toolbar (ADR-043), so the count sits here. */}
        <span className="text-muted-foreground lg:hidden">
          <DocumentCountShort count={count} />
        </span>
        <Button
          size="sm"
          variant="outline"
          className="ml-auto h-6"
          aria-expanded={sidePane.open}
          onClick={sidePane.toggle}
        >
          記事情報
        </Button>
        {storageProblem === "load" && (
          <span role="alert" className="text-destructive">
            端末の保存領域を読み込めません。リモートの内容を表示しています。
          </span>
        )}
        {storageProblem === "save" && (
          <span role="alert" className="text-destructive">
            端末に保存できませんでした。このまま閉じると編集が失われます。
          </span>
        )}
        {resumed.remoteChangedSinceEdit && (
          <span role="alert" className="text-destructive">
            編集を始めた後にリモートが更新されています。端末内の内容を表示しています。
          </span>
        )}
      </div>

      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1">
          <AtomicCodeMirrorEditor
            key={articleId}
            markdownSource={resumed.body}
            onMarkdownChange={(body) => handleContentChange({ body })}
            editorHandleRef={handleRef}
            extensions={editorExtensions}
          />
        </div>

        {/* A sheet on narrower screens so the body keeps the full width while typing (ADR-043). */}
        <ResponsivePane
          pane={sidePane}
          side="bottom"
          label="記事情報"
          className="w-80 overflow-y-auto border-l border-border"
        >
          <div
            role="group"
            aria-label="表示する情報"
            // Stays reachable while a long outline or Frontmatter scrolls beneath it.
            className="sticky top-0 z-10 flex gap-1 border-b border-border bg-background px-2 py-1"
          >
            {SIDE_TABS.map(({ tab, label }) => (
              <Button
                key={tab}
                size="sm"
                variant={sideTab === tab ? "secondary" : "ghost"}
                aria-pressed={sideTab === tab}
                onClick={() => setSideTab(tab)}
              >
                {label}
              </Button>
            ))}
            {/* Tapping above the sheet closes it too, but nothing on screen says so. */}
            {sidePane.isOverlay && (
              <Button
                variant="ghost"
                size="icon"
                className="ml-auto"
                onClick={() => sidePane.setOpen(false)}
                aria-label="記事情報を閉じる"
              >
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>

          {/* Hidden rather than unmounted, so a half-typed YAML edit survives a look at the outline. */}
          <div hidden={sideTab !== "frontmatter"}>
            <FrontmatterPanel
              articleType={articleType}
              frontmatterRaw={frontmatterRaw}
              remoteFrontmatterRaw={remote.frontmatterRaw}
              tagSuggestions={tagSuggestions}
              onChange={(raw) => {
                setFrontmatterRaw(raw);
                handleContentChange({ frontmatterRaw: raw });
              }}
            />
          </div>
          <div hidden={sideTab !== "outline"}>
            <OutlinePanel
              headings={outline.headings}
              onSelect={(heading) => {
                // On a phone the sheet covers the body, so it gets out of the way of the jump.
                if (sidePane.isOverlay) {
                  sidePane.setOpen(false);
                }
                outline.jumpTo(heading);
              }}
            />
          </div>
          <div hidden={sideTab !== "backlinks"}>
            <BacklinksPanel backlinks={backlinks.articles} failed={backlinks.failed} />
          </div>
        </ResponsivePane>
      </div>

      <MarkdownToolbar editorHandleRef={handleRef} />

      <div className="hidden justify-end border-t border-border px-4 py-1 text-xs text-muted-foreground lg:flex">
        <DocumentCountLong count={count} />
      </div>
    </div>
  );
}
