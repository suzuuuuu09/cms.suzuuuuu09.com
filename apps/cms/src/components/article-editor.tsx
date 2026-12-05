import { AtomicCodeMirrorEditor, type AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import "@atomic-editor/editor/styles.css";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import {
  DocumentCountLong,
  DocumentCountShort,
  useDocumentCount,
} from "@/components/text-count-status";
import { Badge } from "@/components/ui/badge";
import {
  loadUnsyncedChange,
  type RemoteArticle,
  type ResumedArticle,
  recordEdit,
  resumeArticle,
} from "@/lib/unsynced-changes";

// ADR-039: save to the device 500 ms after typing stops.
export const LOCAL_SAVE_DELAY_MS = 500;

interface ArticleEditorProps {
  articleId: string;
  remote: RemoteArticle;
  onUnsyncedChange?: (articleId: string, hasUnsyncedChange: boolean) => void;
  editorHandleRef?: RefObject<AtomicCodeMirrorEditorHandle | null>;
}

export function ArticleEditor({
  articleId,
  remote,
  onUnsyncedChange,
  editorHandleRef,
}: ArticleEditorProps) {
  const [resumed, setResumed] = useState<ResumedArticle | null>(null);
  const [hasUnsyncedChange, setHasUnsyncedChange] = useState(false);
  const [storageProblem, setStorageProblem] = useState<"load" | "save" | null>(null);
  const { count, extension: countExtension } = useDocumentCount(resumed?.body ?? "");
  const editorExtensions = useMemo(() => [countExtension], [countExtension]);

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
      setResumed(next);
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
    body: string;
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

    recordEdit(edit.articleId, edit.body, edit.remote, edit.baseRevision).then(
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

  const handleMarkdownChange = (body: string) => {
    if (!resumed) {
      return;
    }
    pendingEdit.current = { articleId, body, remote, baseRevision: resumed.baseRevision };
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => flushRef.current(), LOCAL_SAVE_DELAY_MS);

    const unsynced = body !== remote.body;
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
        <span className="text-muted-foreground md:hidden">
          <DocumentCountShort count={count} />
        </span>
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

      <div className="min-h-0 flex-1">
        <AtomicCodeMirrorEditor
          key={articleId}
          markdownSource={resumed.body}
          onMarkdownChange={handleMarkdownChange}
          editorHandleRef={editorHandleRef}
          extensions={editorExtensions}
        />
      </div>

      <div className="hidden justify-end border-t border-border px-4 py-1 text-xs text-muted-foreground md:flex">
        <DocumentCountLong count={count} />
      </div>
    </div>
  );
}
