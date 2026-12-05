import { AtomicCodeMirrorEditor, type AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import "@atomic-editor/editor/styles.css";
import type { ArticleType } from "@cms/api-contract/schemas";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { FrontmatterPanel } from "@/components/frontmatter-panel";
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
import { hardBreakKeymap } from "@/lib/markdown-commands";

// ADR-039: save to the device 500 ms after typing stops.
export const LOCAL_SAVE_DELAY_MS = 500;

interface ArticleEditorProps {
  articleId: string;
  articleType: ArticleType;
  remote: RemoteArticle;
  onUnsyncedChange?: (articleId: string, hasUnsyncedChange: boolean) => void;
  editorHandleRef?: RefObject<AtomicCodeMirrorEditorHandle | null>;
}

export function ArticleEditor({
  articleId,
  articleType,
  remote,
  onUnsyncedChange,
  editorHandleRef,
}: ArticleEditorProps) {
  const [resumed, setResumed] = useState<ResumedArticle | null>(null);
  const [frontmatterRaw, setFrontmatterRaw] = useState("");
  const frontmatterPane = usePane("cms.pane.frontmatter");
  // The editor owns the body text, so the latest of both halves is kept here
  // for whichever half changes next to save them together.
  const latestContent = useRef<ArticleContent>({ body: "", frontmatterRaw: "" });
  const [hasUnsyncedChange, setHasUnsyncedChange] = useState(false);
  const [storageProblem, setStorageProblem] = useState<"load" | "save" | null>(null);
  const { count, extension: countExtension } = useDocumentCount(resumed?.body ?? "");
  const editorExtensions = useMemo(() => [countExtension, hardBreakKeymap], [countExtension]);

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
          aria-expanded={frontmatterPane.open}
          onClick={frontmatterPane.toggle}
        >
          Frontmatter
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
            editorHandleRef={editorHandleRef}
            extensions={editorExtensions}
          />
        </div>

        {/* A sheet on narrower screens so the body keeps the full width while typing (ADR-043). */}
        <ResponsivePane
          pane={frontmatterPane}
          side="bottom"
          label="Frontmatter"
          className="w-80 overflow-y-auto border-l border-border"
        >
          <FrontmatterPanel
            articleType={articleType}
            frontmatterRaw={frontmatterRaw}
            remoteFrontmatterRaw={remote.frontmatterRaw}
            onChange={(raw) => {
              setFrontmatterRaw(raw);
              handleContentChange({ frontmatterRaw: raw });
            }}
          />
        </ResponsivePane>
      </div>

      <div className="hidden justify-end border-t border-border px-4 py-1 text-xs text-muted-foreground lg:flex">
        <DocumentCountLong count={count} />
      </div>
    </div>
  );
}
