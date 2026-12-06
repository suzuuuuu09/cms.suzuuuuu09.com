import { AtomicCodeMirrorEditor, type AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import "@atomic-editor/editor/styles.css";
import type { CmsRpcClient } from "@cms/api-contract/client";
import {
  type ArticleDocument,
  type ArticleSummary,
  type ArticleType,
  checkDraftFrontmatter,
  editFrontmatterField,
  readFrontmatter,
  slugSchema,
} from "@cms/api-contract/schemas";
import { X } from "lucide-react";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BacklinksPanel } from "@/components/backlinks-panel";
import { FrontmatterPanel } from "@/components/frontmatter-panel";
import { MarkdownToolbar } from "@/components/markdown-toolbar";
import { MissingArticleBanner } from "@/components/missing-article-banner";
import { OutlinePanel, useOutline } from "@/components/outline-panel";
import { ResponsivePane, usePane } from "@/components/responsive-pane";
import {
  DocumentCountLong,
  DocumentCountShort,
  useDocumentCount,
} from "@/components/text-count-status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { describeCreateError, SLUG_FORMAT_MESSAGE } from "@/lib/article-creation";
import { articleReferenceCompletion } from "@/lib/article-reference-completion";
import { hardBreakMarks } from "@/lib/hard-break-marks";
import { hardBreakKeymap } from "@/lib/markdown-commands";
import { useRemoteEditorSync } from "@/lib/remote-editor-sync";
import {
  BACKOFF_INITIAL_MS,
  BACKOFF_MAX_MS,
  classifySyncError,
  computeRetryDelayMs,
  parseApiErrorResponse,
} from "@/lib/sync-polling";
import { createTabSync, type TabSyncClient } from "@/lib/tab-sync";
import {
  type ArticleContent,
  clearUnsyncedChange,
  differsFromRemote,
  loadUnsyncedChange,
  type RemoteArticle,
  type ResumedArticle,
  recordEdit,
  resumeArticle,
} from "@/lib/unsynced-changes";

// ADR-039 & ADR-060: local IndexedDB and remote GitHub auto-save intervals.
export const LOCAL_SAVE_DELAY_MS = 500;
export const LOCAL_SAVE_MAX_WAIT_MS = 5_000;
export const REMOTE_SAVE_DELAY_MS = 30_000;
export const REMOTE_SAVE_MAX_WAIT_MS = 5 * 60 * 1000;
export { BACKOFF_INITIAL_MS, BACKOFF_MAX_MS };

export interface SyncTimings {
  localSaveDelayMs: number;
  localSaveMaxWaitMs: number;
  remoteSaveDelayMs: number;
  remoteSaveMaxWaitMs: number;
  backoffInitialMs: number;
  backoffMaxMs: number;
  // How long another tab's edit lock lasts without hearing from it; a
  // crashed tab never says goodbye.
  otherTabTimeoutMs: number;
}

// Well above the once-a-minute timers browsers allow hidden tabs, so a live
// tab in the background is never mistaken for a crashed one.
export const OTHER_TAB_TIMEOUT_MS = 90_000;

const DEFAULT_SYNC_TIMINGS: SyncTimings = {
  localSaveDelayMs: LOCAL_SAVE_DELAY_MS,
  localSaveMaxWaitMs: LOCAL_SAVE_MAX_WAIT_MS,
  remoteSaveDelayMs: REMOTE_SAVE_DELAY_MS,
  remoteSaveMaxWaitMs: REMOTE_SAVE_MAX_WAIT_MS,
  backoffInitialMs: BACKOFF_INITIAL_MS,
  backoffMaxMs: BACKOFF_MAX_MS,
  otherTabTimeoutMs: OTHER_TAB_TIMEOUT_MS,
};

type SyncBlock =
  | { kind: "conflict" }
  | { kind: "auth" }
  | { kind: "unavailable" }
  | { kind: "missing" }
  | { kind: "invalid-frontmatter"; message: string }
  | { kind: "fatal"; code: "UPSTREAM_MISCONFIGURED" | "INCOMPATIBLE_API_VERSION"; message: string };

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
  client?: CmsRpcClient;
  syncTimings?: Partial<SyncTimings>;
  remoteMissing?: boolean;
  syncPausedReason?: "auth" | "fatal" | null;
  onRemoteSynced?: (doc: ArticleDocument) => void;
  onArticleRecreated?: (doc: ArticleDocument) => void;
  onAuthExpired?: () => void;
  onFatalSyncError?: (
    code: "UPSTREAM_MISCONFIGURED" | "INCOMPATIBLE_API_VERSION",
    message: string,
  ) => void;
  onRefreshBacklinks?: () => void;
  onOpenList?: () => void;
}

function defaultSlugOf(articleId: string, frontmatterRaw: string): string {
  const read = readFrontmatter(frontmatterRaw);
  if (read.ok && typeof read.fields.slug === "string" && read.fields.slug) {
    return read.fields.slug;
  }
  return (articleId.split("/").at(-1) ?? articleId).replace(/\.md$/, "");
}

function formatFrontmatterIssue(
  articleType: ArticleType,
  frontmatterRaw: string,
  remoteFrontmatterRaw: string,
): string | null {
  const issues = checkDraftFrontmatter(articleType, frontmatterRaw, remoteFrontmatterRaw);
  const first = issues[0];
  if (!first) {
    return null;
  }
  return `${first.field ? first.field : "YAML"}：${first.message}`;
}

export function ArticleEditor({
  articleId,
  articleType,
  remote,
  articles = [],
  backlinks = { articles: null, failed: false },
  onUnsyncedChange,
  editorHandleRef,
  client,
  syncTimings,
  remoteMissing = false,
  syncPausedReason = null,
  onRemoteSynced,
  onArticleRecreated,
  onAuthExpired,
  onFatalSyncError,
  onRefreshBacklinks,
  onOpenList,
}: ArticleEditorProps) {
  const timings = useMemo<SyncTimings>(
    () => ({ ...DEFAULT_SYNC_TIMINGS, ...syncTimings }),
    [syncTimings],
  );
  const timingsRef = useRef(timings);
  timingsRef.current = timings;

  const clientRef = useRef(client);
  clientRef.current = client;
  const remoteMissingRef = useRef(remoteMissing);
  remoteMissingRef.current = remoteMissing;
  const syncPausedReasonRef = useRef(syncPausedReason);
  syncPausedReasonRef.current = syncPausedReason;

  const [resumed, setResumed] = useState<ResumedArticle | null>(null);
  const [frontmatterRaw, setFrontmatterRaw] = useState("");
  const [remoteFrontmatterRaw, setRemoteFrontmatterRaw] = useState(remote.frontmatterRaw);
  const sidePane = usePane("cms.pane.frontmatter");

  // The editor owns the body text, so the latest of both halves is kept here
  // for whichever half changes next to save them together.
  const latestContent = useRef<ArticleContent>({ body: "", frontmatterRaw: "" });
  const remoteRef = useRef<RemoteArticle>(remote);
  const baseRef = useRef<{ revision: string; body?: string; frontmatterRaw?: string }>({
    revision: remote.revision,
    body: remote.body,
    frontmatterRaw: remote.frontmatterRaw,
  });

  const [hasUnsyncedChange, setHasUnsyncedChange] = useState(false);
  const hasUnsyncedRef = useRef(false);
  const updateHasUnsynced = useCallback((next: boolean) => {
    hasUnsyncedRef.current = next;
    setHasUnsyncedChange(next);
  }, []);

  const [saving, setSaving] = useState(false);
  const savingInFlightRef = useRef(false);
  const queuedManualSaveRef = useRef(false);
  const consecutiveFailuresRef = useRef(0);

  const [storageProblem, setStorageProblem] = useState<"load" | "save" | null>(null);
  const [syncBlock, setSyncBlockState] = useState<SyncBlock | null>(null);
  const syncBlockRef = useRef<SyncBlock | null>(null);
  const updateSyncBlock = useCallback((next: SyncBlock | null) => {
    syncBlockRef.current = next;
    setSyncBlockState(next);
  }, []);

  const otherTabIdsRef = useRef<Set<string>>(new Set());
  // Tab id -> when it last said it holds unsynced edits.
  const editingTabIdsRef = useRef<Map<string, number>>(new Map());
  const [otherTabOpen, setOtherTabOpen] = useState(false);
  const [otherTabEditing, setOtherTabEditingState] = useState(false);
  const otherTabEditingRef = useRef(false);
  const syncTabFlags = useCallback(() => {
    setOtherTabOpen(otherTabIdsRef.current.size > 0);
    const editing = editingTabIdsRef.current.size > 0;
    otherTabEditingRef.current = editing;
    setOtherTabEditingState(editing);
  }, []);

  const [recreateSlug, setRecreateSlug] = useState(() =>
    defaultSlugOf(articleId, remote.frontmatterRaw),
  );
  const [recreateError, setRecreateError] = useState<string | null>(null);
  const [recreating, setRecreating] = useState(false);

  const { count, extension: countExtension } = useDocumentCount(resumed?.body ?? "");
  const ownEditorHandleRef = useRef<AtomicCodeMirrorEditorHandle | null>(null);
  const handleRef = editorHandleRef ?? ownEditorHandleRef;
  const outline = useOutline();
  const [sideTab, setSideTab] = useState<SideTab>("frontmatter");
  const { remoteSyncExtension, applyRemoteBody, applyingRemoteRef } = useRemoteEditorSync();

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
    () => [
      countExtension,
      outline.extension,
      remoteSyncExtension,
      hardBreakKeymap,
      hardBreakMarks,
      referenceCompletion,
    ],
    [countExtension, outline.extension, remoteSyncExtension, referenceCompletion],
  );

  // The pending edit carries its own article and base so that a flush running
  // after switching articles still saves under the article it was typed into.
  const pendingEdit = useRef<{
    articleId: string;
    content: ArticleContent;
    remote: RemoteArticle;
    baseRevision: string;
    baseContent?: ArticleContent;
  } | null>(null);
  const localSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const localSaveMaxTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const remoteSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const remoteSaveMaxTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const backoffTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearLocalTimers = useCallback(() => {
    clearTimeout(localSaveTimer.current);
    localSaveTimer.current = undefined;
    clearTimeout(localSaveMaxTimer.current);
    localSaveMaxTimer.current = undefined;
  }, []);

  const clearRemoteTimers = useCallback(() => {
    clearTimeout(remoteSaveTimer.current);
    remoteSaveTimer.current = undefined;
    clearTimeout(remoteSaveMaxTimer.current);
    remoteSaveMaxTimer.current = undefined;
    clearTimeout(backoffTimer.current);
    backoffTimer.current = undefined;
  }, []);

  const flushRef = useRef<() => void>(() => {});
  flushRef.current = () => {
    clearLocalTimers();
    const edit = pendingEdit.current;
    if (!edit || otherTabEditingRef.current) {
      pendingEdit.current = null;
      return;
    }
    pendingEdit.current = null;

    recordEdit(edit.articleId, edit.content, edit.remote, edit.baseRevision, edit.baseContent).then(
      () => setStorageProblem((problem) => (problem === "save" ? null : problem)),
      () => {
        // Put the edit back unless newer text replaced it, so the next flush
        // (typing, hiding the page) retries instead of losing it silently.
        pendingEdit.current ??= edit;
        setStorageProblem("save");
      },
    );
  };

  const tabSyncRef = useRef<TabSyncClient | null>(null);
  // Lets the tab channel re-run the edit handling with the current render's state.
  const handleContentChangeRef = useRef<(change: Partial<ArticleContent>) => void>(() => {});

  const scheduleRemoteSave = useCallback(() => {
    if (!clientRef.current || remoteMissingRef.current || syncPausedReasonRef.current !== null) {
      return;
    }
    if (!differsFromRemote(latestContent.current, remoteRef.current)) {
      clearRemoteTimers();
      return;
    }
    // "unavailable" is left out: an edit back to the remote text cancels the
    // backoff retry, and the next edit must be able to schedule a save again.
    const block = syncBlockRef.current;
    if (otherTabEditingRef.current || (block !== null && block.kind !== "unavailable")) {
      return;
    }

    clearTimeout(remoteSaveTimer.current);
    remoteSaveTimer.current = setTimeout(
      () => void saveToRemoteRef.current(false),
      timingsRef.current.remoteSaveDelayMs,
    );
    if (remoteSaveMaxTimer.current === undefined) {
      remoteSaveMaxTimer.current = setTimeout(
        () => void saveToRemoteRef.current(false),
        timingsRef.current.remoteSaveMaxWaitMs,
      );
    }
  }, [clearRemoteTimers]);

  const saveToRemoteRef = useRef<(manual?: boolean) => Promise<void>>(async () => {});
  saveToRemoteRef.current = async (manual = false) => {
    const activeClient = clientRef.current;
    if (!activeClient || remoteMissingRef.current) {
      return;
    }

    const currentBlock = syncBlockRef.current;
    if (
      syncPausedReasonRef.current === "fatal" ||
      currentBlock?.kind === "conflict" ||
      currentBlock?.kind === "fatal" ||
      currentBlock?.kind === "missing"
    ) {
      return;
    }

    const issue = formatFrontmatterIssue(
      articleType,
      latestContent.current.frontmatterRaw,
      remoteRef.current.frontmatterRaw,
    );
    if (issue) {
      clearRemoteTimers();
      updateSyncBlock({ kind: "invalid-frontmatter", message: issue });
      if (manual) {
        setSideTab("frontmatter");
        sidePane.setOpen(true);
      }
      return;
    }

    if (!differsFromRemote(latestContent.current, remoteRef.current)) {
      clearRemoteTimers();
      return;
    }

    if (!manual) {
      if (
        syncPausedReasonRef.current === "auth" ||
        otherTabEditingRef.current ||
        (currentBlock !== null && currentBlock.kind !== "unavailable")
      ) {
        return;
      }
    }

    if (savingInFlightRef.current) {
      if (manual) {
        queuedManualSaveRef.current = true;
      }
      return;
    }

    const sent = { ...latestContent.current };
    const sentRevision = remoteRef.current.revision;
    clearRemoteTimers();
    savingInFlightRef.current = true;
    setSaving(true);

    try {
      const res = await activeClient.api.articles.item.$patch({
        json: {
          id: articleId,
          revision: sentRevision,
          body: sent.body,
          frontmatterRaw: sent.frontmatterRaw,
        },
      });

      if (!res.ok) {
        const action = classifySyncError(await parseApiErrorResponse(res));
        if (action.kind === "auth") {
          updateSyncBlock({ kind: "auth" });
          onAuthExpired?.();
          return;
        }
        if (action.kind === "conflict") {
          updateSyncBlock({ kind: "conflict" });
          return;
        }
        if (action.kind === "invalid-frontmatter") {
          updateSyncBlock({ kind: "invalid-frontmatter", message: action.message });
          if (manual) {
            setSideTab("frontmatter");
            sidePane.setOpen(true);
          }
          return;
        }
        if (action.kind === "missing") {
          updateSyncBlock({ kind: "missing" });
          return;
        }
        if (action.kind === "fatal") {
          updateSyncBlock({ kind: "fatal", code: action.code, message: action.message });
          onFatalSyncError?.(action.code, action.message);
          return;
        }

        consecutiveFailuresRef.current += 1;
        const delay = computeRetryDelayMs(
          consecutiveFailuresRef.current,
          action.retryAfterSeconds,
          timingsRef.current.backoffInitialMs,
          timingsRef.current.backoffMaxMs,
        );
        updateSyncBlock({ kind: "unavailable" });
        backoffTimer.current = setTimeout(() => void saveToRemoteRef.current(false), delay);
        return;
      }

      const savedDoc = (await res.json()).data;
      consecutiveFailuresRef.current = 0;
      const nextRemote: RemoteArticle = {
        body: savedDoc.body,
        frontmatterRaw: savedDoc.frontmatterRaw,
        revision: savedDoc.revision,
      };
      remoteRef.current = nextRemote;
      setRemoteFrontmatterRaw(nextRemote.frontmatterRaw);
      baseRef.current = {
        revision: savedDoc.revision,
        body: savedDoc.body,
        frontmatterRaw: savedDoc.frontmatterRaw,
      };
      updateSyncBlock(null);
      editingTabIdsRef.current.clear();
      syncTabFlags();
      tabSyncRef.current?.postSynced(savedDoc);
      onRemoteSynced?.(savedDoc);

      if (differsFromRemote(latestContent.current, nextRemote)) {
        pendingEdit.current = {
          articleId,
          content: latestContent.current,
          remote: nextRemote,
          baseRevision: savedDoc.revision,
          baseContent: { body: savedDoc.body, frontmatterRaw: savedDoc.frontmatterRaw },
        };
        flushRef.current();
      } else {
        pendingEdit.current = null;
        await clearUnsyncedChange(articleId).catch(() => {});
        updateHasUnsynced(false);
        onUnsyncedChange?.(articleId, false);
      }
    } catch {
      consecutiveFailuresRef.current += 1;
      const delay = computeRetryDelayMs(
        consecutiveFailuresRef.current,
        undefined,
        timingsRef.current.backoffInitialMs,
        timingsRef.current.backoffMaxMs,
      );
      updateSyncBlock({ kind: "unavailable" });
      backoffTimer.current = setTimeout(() => void saveToRemoteRef.current(false), delay);
    } finally {
      savingInFlightRef.current = false;
      setSaving(false);
      if (queuedManualSaveRef.current) {
        queuedManualSaveRef.current = false;
        if (differsFromRemote(latestContent.current, remoteRef.current)) {
          void saveToRemoteRef.current(true);
        }
      } else if (differsFromRemote(latestContent.current, remoteRef.current)) {
        scheduleRemoteSave();
      }
    }
  };

  const applyRemoteUpdate = useCallback(
    (nextRemote: RemoteArticle) => {
      const prevRemote = remoteRef.current;
      if (
        nextRemote.revision === prevRemote.revision &&
        nextRemote.body === prevRemote.body &&
        nextRemote.frontmatterRaw === prevRemote.frontmatterRaw
      ) {
        return;
      }

      if (!differsFromRemote(latestContent.current, nextRemote)) {
        remoteRef.current = nextRemote;
        setRemoteFrontmatterRaw(nextRemote.frontmatterRaw);
        baseRef.current = {
          revision: nextRemote.revision,
          body: nextRemote.body,
          frontmatterRaw: nextRemote.frontmatterRaw,
        };
        pendingEdit.current = null;
        clearLocalTimers();
        clearRemoteTimers();
        void clearUnsyncedChange(articleId).catch(() => {});
        updateSyncBlock(null);
        updateHasUnsynced(false);
        onUnsyncedChange?.(articleId, false);
        return;
      }

      const hadLocalDiff =
        hasUnsyncedRef.current || differsFromRemote(latestContent.current, prevRemote);
      remoteRef.current = nextRemote;
      setRemoteFrontmatterRaw(nextRemote.frontmatterRaw);

      if (hadLocalDiff) {
        clearRemoteTimers();
        updateSyncBlock({ kind: "conflict" });
        return;
      }

      baseRef.current = {
        revision: nextRemote.revision,
        body: nextRemote.body,
        frontmatterRaw: nextRemote.frontmatterRaw,
      };
      latestContent.current = {
        body: nextRemote.body,
        frontmatterRaw: nextRemote.frontmatterRaw,
      };
      setFrontmatterRaw(nextRemote.frontmatterRaw);
      applyRemoteBody(nextRemote.body);
      updateSyncBlock(null);
      updateHasUnsynced(false);
    },
    [
      applyRemoteBody,
      articleId,
      clearLocalTimers,
      clearRemoteTimers,
      onUnsyncedChange,
      updateHasUnsynced,
      updateSyncBlock,
    ],
  );

  // Initial load happens once per articleId; subsequent remote updates go through applyRemoteUpdate.
  useEffect(() => {
    let cancelled = false;
    setResumed(null);
    updateSyncBlock(null);
    otherTabIdsRef.current.clear();
    editingTabIdsRef.current.clear();
    syncTabFlags();
    consecutiveFailuresRef.current = 0;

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
      const initialRemote = remoteRef.current;
      const next = resumeArticle(initialRemote, local);
      if (local && !next.hasUnsyncedChange) {
        void clearUnsyncedChange(articleId).catch(() => {});
        onUnsyncedChange?.(articleId, false);
      }
      latestContent.current = { body: next.body, frontmatterRaw: next.frontmatterRaw };
      baseRef.current = {
        revision: next.baseRevision,
        body: next.baseBody,
        frontmatterRaw: next.baseFrontmatterRaw,
      };
      setResumed(next);
      setFrontmatterRaw(next.frontmatterRaw);
      setRemoteFrontmatterRaw(initialRemote.frontmatterRaw);
      updateHasUnsynced(next.hasUnsyncedChange);
      setRecreateSlug(defaultSlugOf(articleId, next.frontmatterRaw));

      if (otherTabIdsRef.current.size > 0) {
        tabSyncRef.current?.postPresence(articleId, next.hasUnsyncedChange);
      }

      if (next.remoteChangedSinceEdit) {
        updateSyncBlock({ kind: "conflict" });
      } else if (next.hasUnsyncedChange) {
        const issue = formatFrontmatterIssue(
          articleType,
          next.frontmatterRaw,
          initialRemote.frontmatterRaw,
        );
        if (issue) {
          updateSyncBlock({ kind: "invalid-frontmatter", message: issue });
        } else {
          scheduleRemoteSave();
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [
    articleId,
    articleType,
    onUnsyncedChange,
    scheduleRemoteSave,
    syncTabFlags,
    updateHasUnsynced,
    updateSyncBlock,
  ]);

  useEffect(() => {
    if (remoteMissing) {
      clearRemoteTimers();
    }
  }, [clearRemoteTimers, remoteMissing]);

  useEffect(() => {
    if (syncPausedReason === "auth") {
      clearRemoteTimers();
      updateSyncBlock({ kind: "auth" });
    } else if (syncPausedReason === "fatal") {
      clearRemoteTimers();
      if (syncBlockRef.current?.kind !== "fatal") {
        updateSyncBlock({
          kind: "fatal",
          code: "UPSTREAM_MISCONFIGURED",
          message: "API 側のエラーにより同期を停止しています。",
        });
      }
    }
  }, [clearRemoteTimers, syncPausedReason, updateSyncBlock]);

  useEffect(() => {
    if (!resumed) {
      return;
    }
    applyRemoteUpdate(remote);
  }, [applyRemoteUpdate, remote, resumed]);

  useEffect(() => {
    const holdEditLock = (tabId: string) => {
      // Two tabs that both typed before hearing of each other would hold each
      // other forever; the lower tab id keeps the article and says so.
      const ownsArticle = hasUnsyncedRef.current && editingTabIdsRef.current.size === 0;
      if (ownsArticle && channel.tabId < tabId) {
        channel.postPresence(articleId, true);
        return;
      }

      editingTabIdsRef.current.set(tabId, Date.now());
      pendingEdit.current = null;
      clearLocalTimers();
      clearRemoteTimers();
    };

    // Typing while another tab held the article only reached memory, so it
    // is stored and scheduled once no tab holds the article any more.
    const resumeOwnEditsIfFree = () => {
      syncTabFlags();
      if (editingTabIdsRef.current.size === 0) {
        handleContentChangeRef.current({});
      }
    };

    const releaseEditLock = (tabId: string) => {
      if (editingTabIdsRef.current.delete(tabId)) {
        resumeOwnEditsIfFree();
      } else {
        syncTabFlags();
      }
    };

    const channel = createTabSync((message) => {
      if (message.articleId !== articleId) {
        return;
      }
      if (message.type === "opened") {
        otherTabIdsRef.current.add(message.tabId);
        syncTabFlags();
        channel.postPresence(articleId, hasUnsyncedRef.current);
        return;
      }
      if (message.type === "presence") {
        otherTabIdsRef.current.add(message.tabId);
        if (message.hasUnsynced) {
          holdEditLock(message.tabId);
          syncTabFlags();
        } else {
          releaseEditLock(message.tabId);
        }
        return;
      }
      if (message.type === "local-edit") {
        otherTabIdsRef.current.add(message.tabId);
        holdEditLock(message.tabId);
        syncTabFlags();
        return;
      }
      if (message.type === "synced") {
        const wasHeld = editingTabIdsRef.current.delete(message.tabId);
        syncTabFlags();
        applyRemoteUpdate({
          body: message.doc.body,
          frontmatterRaw: message.doc.frontmatterRaw,
          revision: message.doc.revision,
        });
        onRemoteSynced?.(message.doc);
        if (wasHeld) {
          resumeOwnEditsIfFree();
        }
        return;
      }
      if (message.type === "cleared") {
        releaseEditLock(message.tabId);
        return;
      }
      if (message.type === "closed") {
        otherTabIdsRef.current.delete(message.tabId);
        releaseEditLock(message.tabId);
      }
    });
    tabSyncRef.current = channel;
    channel.postOpened(articleId);

    // The tab holding unsynced edits repeats its presence so the others can
    // tell a live lock from one left behind by a crashed tab.
    const timeoutMs = timingsRef.current.otherTabTimeoutMs;
    const heartbeat = setInterval(() => {
      const ownsArticle = hasUnsyncedRef.current && editingTabIdsRef.current.size === 0;
      if (ownsArticle && otherTabIdsRef.current.size > 0) {
        channel.postPresence(articleId, true);
      }

      const staleBefore = Date.now() - timeoutMs;
      let expired = false;
      for (const [tabId, lastHeard] of editingTabIdsRef.current) {
        if (lastHeard < staleBefore) {
          editingTabIdsRef.current.delete(tabId);
          expired = true;
        }
      }
      if (expired) {
        resumeOwnEditsIfFree();
      }
    }, timeoutMs / 3);

    return () => {
      clearInterval(heartbeat);
      channel.postClosed(articleId);
      channel.close();
      tabSyncRef.current = null;
    };
  }, [
    applyRemoteUpdate,
    articleId,
    clearLocalTimers,
    clearRemoteTimers,
    onRemoteSynced,
    syncTabFlags,
  ]);

  const retryUnavailableNow = useCallback(() => {
    if (syncBlockRef.current?.kind !== "unavailable") {
      return;
    }
    clearTimeout(backoffTimer.current);
    backoffTimer.current = undefined;
    consecutiveFailuresRef.current = 0;
    void saveToRemoteRef.current(false);
  }, []);

  useEffect(() => {
    // Mobile browsers may discard a hidden tab without further events, so this
    // is the last reliable moment to keep what was typed.
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden") {
        flushRef.current();
      } else if (document.visibilityState === "visible") {
        retryUnavailableNow();
      }
    };
    const onPageHide = () => {
      flushRef.current();
      tabSyncRef.current?.postClosed(articleId);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveToRemoteRef.current(true);
      }
    };

    document.addEventListener("visibilitychange", flushWhenHidden);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("online", retryUnavailableNow);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("visibilitychange", flushWhenHidden);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("online", retryUnavailableNow);
      window.removeEventListener("keydown", onKeyDown);
      clearRemoteTimers();
      flushRef.current();
    };
  }, [articleId, clearRemoteTimers, retryUnavailableNow]);

  const handleContentChange = (change: Partial<ArticleContent>) => {
    if (applyingRemoteRef.current || !resumed) {
      return;
    }

    const content = { ...latestContent.current, ...change };
    latestContent.current = content;

    // Prevent overwriting another tab's IndexedDB record while it holds unsynced edits.
    if (otherTabEditingRef.current) {
      pendingEdit.current = null;
      clearLocalTimers();
      clearRemoteTimers();
      return;
    }

    const currentRemote = remoteRef.current;
    const base = baseRef.current;
    pendingEdit.current = {
      articleId,
      content,
      remote: currentRemote,
      baseRevision: base.revision,
      ...(base.body !== undefined && base.frontmatterRaw !== undefined
        ? { baseContent: { body: base.body, frontmatterRaw: base.frontmatterRaw } }
        : {}),
    };

    clearTimeout(localSaveTimer.current);
    localSaveTimer.current = setTimeout(
      () => flushRef.current(),
      timingsRef.current.localSaveDelayMs,
    );
    const unsynced = differsFromRemote(content, currentRemote);
    if (unsynced && localSaveMaxTimer.current === undefined) {
      localSaveMaxTimer.current = setTimeout(
        () => flushRef.current(),
        timingsRef.current.localSaveMaxWaitMs,
      );
    }

    if (unsynced !== hasUnsyncedRef.current) {
      updateHasUnsynced(unsynced);
      onUnsyncedChange?.(articleId, unsynced);
    }

    if (unsynced) {
      tabSyncRef.current?.postLocalEdit(articleId);
      const issue = formatFrontmatterIssue(
        articleType,
        content.frontmatterRaw,
        currentRemote.frontmatterRaw,
      );
      if (issue) {
        clearRemoteTimers();
        updateSyncBlock({ kind: "invalid-frontmatter", message: issue });
      } else {
        if (syncBlockRef.current?.kind === "invalid-frontmatter") {
          updateSyncBlock(null);
        }
        scheduleRemoteSave();
      }
    } else {
      clearRemoteTimers();
      tabSyncRef.current?.postCleared(articleId);
      if (
        syncBlockRef.current?.kind === "invalid-frontmatter" ||
        syncBlockRef.current?.kind === "conflict"
      ) {
        updateSyncBlock(null);
      }
    }
  };

  handleContentChangeRef.current = handleContentChange;

  const handleDiscardLocal = async () => {
    const wasMissing = remoteMissingRef.current || syncBlockRef.current?.kind === "missing";
    pendingEdit.current = null;
    clearLocalTimers();
    clearRemoteTimers();
    await clearUnsyncedChange(articleId).catch(() => {});
    const currentRemote = remoteRef.current;
    baseRef.current = {
      revision: currentRemote.revision,
      body: currentRemote.body,
      frontmatterRaw: currentRemote.frontmatterRaw,
    };
    latestContent.current = {
      body: currentRemote.body,
      frontmatterRaw: currentRemote.frontmatterRaw,
    };
    setFrontmatterRaw(currentRemote.frontmatterRaw);
    applyRemoteBody(currentRemote.body);
    updateHasUnsynced(false);
    updateSyncBlock(wasMissing ? { kind: "missing" } : null);
    tabSyncRef.current?.postCleared(articleId);
    onUnsyncedChange?.(articleId, false);
  };

  const handleRecreateArticle = async () => {
    const activeClient = clientRef.current;
    if (!activeClient || articleType === "page") {
      return;
    }

    if (!slugSchema.safeParse(recreateSlug).success) {
      setRecreateError(SLUG_FORMAT_MESSAGE);
      return;
    }

    setRecreating(true);
    setRecreateError(null);
    try {
      const createRes = await activeClient.api.articles.$post({
        json: { type: articleType, slug: recreateSlug },
      });
      if (!createRes.ok) {
        const parsed = await parseApiErrorResponse(createRes);
        setRecreateError(
          describeCreateError(
            parsed.code,
            articleType,
            recreateSlug,
            parsed.message ?? "記事を再作成できませんでした。",
          ),
        );
        return;
      }

      const created = (await createRes.json()).data;
      let nextFrontmatter = latestContent.current.frontmatterRaw;
      if (defaultSlugOf(articleId, nextFrontmatter) !== recreateSlug) {
        try {
          nextFrontmatter = editFrontmatterField(nextFrontmatter, "slug", recreateSlug);
        } catch {
          // Unparseable YAML is preserved for the user to adjust after recreation.
        }
      }

      let finalDoc = created;
      let editsLeftUnsynced = false;
      if (
        latestContent.current.body !== created.body ||
        nextFrontmatter !== created.frontmatterRaw
      ) {
        const patchRes = await activeClient.api.articles.item.$patch({
          json: {
            id: created.id,
            revision: created.revision,
            body: latestContent.current.body,
            frontmatterRaw: nextFrontmatter,
          },
        });
        if (patchRes.ok) {
          finalDoc = (await patchRes.json()).data;
        } else {
          // The new draft already holds the slug, so recreating again would
          // fail. The edits move to it as unsynced changes that auto-save
          // retries there.
          await recordEdit(
            created.id,
            { body: latestContent.current.body, frontmatterRaw: nextFrontmatter },
            {
              body: created.body,
              frontmatterRaw: created.frontmatterRaw,
              revision: created.revision,
            },
            created.revision,
          );
          editsLeftUnsynced = true;
        }
      }

      pendingEdit.current = null;
      clearLocalTimers();
      clearRemoteTimers();
      // Recreating under the same id shares the record that may now hold the
      // edits a failed save could not deliver.
      if (!editsLeftUnsynced || created.id !== articleId) {
        await clearUnsyncedChange(articleId).catch(() => {});
      }
      remoteRef.current = {
        body: finalDoc.body,
        frontmatterRaw: finalDoc.frontmatterRaw,
        revision: finalDoc.revision,
      };
      setRemoteFrontmatterRaw(finalDoc.frontmatterRaw);
      baseRef.current = {
        revision: finalDoc.revision,
        body: finalDoc.body,
        frontmatterRaw: finalDoc.frontmatterRaw,
      };
      updateSyncBlock(null);
      updateHasUnsynced(false);
      onUnsyncedChange?.(articleId, false);
      onArticleRecreated?.(finalDoc);
    } catch {
      setRecreateError("CMS API に接続できませんでした。");
    } finally {
      setRecreating(false);
    }
  };

  if (!resumed) {
    return <div className="p-4 text-sm text-muted-foreground">読み込み中…</div>;
  }

  const effectiveMissing = remoteMissing || syncBlock?.kind === "missing";
  const saveDisabled =
    saving ||
    effectiveMissing ||
    syncPausedReason === "fatal" ||
    syncBlock?.kind === "conflict" ||
    syncBlock?.kind === "fatal";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs">
        <Badge variant={hasUnsyncedChange ? "secondary" : "outline"}>
          {saving
            ? "GitHub へ保存中…"
            : hasUnsyncedChange
              ? "未同期の変更あり"
              : effectiveMissing
                ? "リモートに記事なし"
                : "リモートと一致"}
        </Badge>
        {client && (
          <Button
            size="sm"
            variant="outline"
            className="h-6"
            disabled={saveDisabled}
            onClick={() => void saveToRemoteRef.current(true)}
          >
            保存
          </Button>
        )}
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
        {otherTabOpen && !otherTabEditing && (
          <span role="status" className="text-muted-foreground">
            別タブでも同じ記事を開いています。
          </span>
        )}
        {otherTabEditing && (
          <span role="alert" className="text-destructive">
            別タブで同じ記事を編集中です。IndexedDB への保存と自動保存を一時停止しています。
          </span>
        )}
        {syncBlock?.kind === "conflict" && (
          <span role="alert" className="text-destructive">
            編集を始めた後にリモートが更新されています。端末内の内容を表示しています（自動保存を停止中）。
          </span>
        )}
        {(syncBlock?.kind === "auth" || syncPausedReason === "auth") && (
          <span role="alert" className="text-destructive">
            認証が切れています。端末内の変更を保持したまま自動保存を停止しました。再ログインしてください。
            {import.meta.env.DEV && (
              <>
                {" "}
                <a className="underline" href="/__dev/login">
                  再ログイン
                </a>
              </>
            )}
          </span>
        )}
        {syncBlock?.kind === "unavailable" && (
          <span role="alert" className="text-destructive">
            GitHub に一時的に接続できません。しばらくして自動再試行します。
          </span>
        )}
        {syncBlock?.kind === "invalid-frontmatter" && (
          <span role="alert" className="text-destructive">
            Frontmatter に不備があるため GitHub への自動保存を一時停止しています（
            {syncBlock.message}）。
          </span>
        )}
        {syncBlock?.kind === "fatal" && (
          <span role="alert" className="text-destructive">
            同期を停止しました（{syncBlock.code}：{syncBlock.message}）。
          </span>
        )}
        {effectiveMissing && (
          <MissingArticleBanner
            articleType={articleType}
            hasUnsyncedChange={hasUnsyncedChange}
            recreateSlug={recreateSlug}
            recreating={recreating}
            recreateError={recreateError}
            onChangeRecreateSlug={setRecreateSlug}
            onRecreate={() => void handleRecreateArticle()}
            onDiscardLocal={() => void handleDiscardLocal()}
            onOpenList={onOpenList}
          />
        )}
      </div>

      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1">
          <AtomicCodeMirrorEditor
            key={articleId}
            documentId={articleId}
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
                onClick={() => {
                  setSideTab(tab);
                  if (tab === "backlinks") {
                    onRefreshBacklinks?.();
                  }
                }}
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
              remoteFrontmatterRaw={remoteFrontmatterRaw}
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
