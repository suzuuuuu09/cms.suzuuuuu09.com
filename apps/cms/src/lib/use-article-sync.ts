import type { CmsRpcClient } from "@cms/api-contract/client";
import {
  type ArticleDocument,
  type ArticleType,
  type CreatableArticleType,
  checkDraftFrontmatter,
  editFrontmatterField,
} from "@cms/api-contract/schemas";
import { EditorState, Transaction } from "@codemirror/state";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  NETWORK_ERROR_MESSAGE,
  formatApiErrorDisplay,
  type ApiErrorDisplayParts,
} from "@/lib/api-error-display";
import { defaultSlugOf, describeCreateError } from "@/lib/article-creation";
import {
  type ConflictField,
  chooseHunk,
  clearPendingConflict,
  type HunkChoice,
  loadPendingConflict,
  type MergeConflict,
  mergeArticle,
  type PendingConflict,
  resolveConflict,
  savePendingConflict,
  startConflict,
} from "@/lib/article-merge";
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

export const LOCAL_SAVE_DELAY_MS = 500;
const LOCAL_SAVE_MAX_WAIT_MS = 5_000;
const REMOTE_SAVE_DELAY_MS = 30_000;
const REMOTE_SAVE_MAX_WAIT_MS = 5 * 60 * 1000;

export interface SyncTimings {
  localSaveDelayMs: number;
  localSaveMaxWaitMs: number;
  remoteSaveDelayMs: number;
  remoteSaveMaxWaitMs: number;
  backoffInitialMs: number;
  backoffMaxMs: number;
  otherTabTimeoutMs: number;
}

// Well above the once-a-minute timers browsers allow hidden tabs, so a live
// tab in the background is never mistaken for a crashed one.
const OTHER_TAB_TIMEOUT_MS = 90_000;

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
  | { kind: "invalid-frontmatter"; parts: ApiErrorDisplayParts }
  | { kind: "fatal"; parts: ApiErrorDisplayParts };

interface ArticleSyncOptions {
  articleId: string;
  articleType: ArticleType;
  remote: RemoteArticle;
  client?: CmsRpcClient;
  syncTimings?: Partial<SyncTimings>;
  remoteMissing: boolean;
  isPublishedOnMain: boolean;
  syncPausedReason: "auth" | "fatal" | null;
  onResumed: (content: ArticleContent) => void;
  onFrontmatterIssue: (field?: string | null) => void;
  onUnsyncedChange?: (articleId: string, hasUnsyncedChange: boolean) => void;
  onRemoteSynced?: (doc: ArticleDocument) => void;
  onArticleRecreated?: (doc: ArticleDocument) => void;
  onAuthExpired?: () => void;
  onFatalSyncError?: (
    code: "UPSTREAM_MISCONFIGURED" | "INCOMPATIBLE_API_VERSION",
    parts: ApiErrorDisplayParts,
  ) => void;
}

function formatFrontmatterIssue(
  articleType: ArticleType,
  frontmatterRaw: string,
  remoteFrontmatterRaw: string,
  isPublishedOnMain: boolean,
): string | null {
  const issues = checkDraftFrontmatter(
    articleType,
    frontmatterRaw,
    remoteFrontmatterRaw,
    isPublishedOnMain,
  );
  const first = issues[0];
  if (!first) {
    return null;
  }
  return `${first.field ? first.field : "YAML"}：${first.message}`;
}

// Records saved before Phase 3 lack the base text (ADR-060).
function knownBase(body?: string, frontmatterRaw?: string): ArticleContent | undefined {
  return body !== undefined && frontmatterRaw !== undefined ? { body, frontmatterRaw } : undefined;
}

// The editor is not mounted yet, so a clean merge only changes the text it
// starts from. The caller stores it, unless another tab owns the record.
function mergeOnResume(
  articleType: ArticleType,
  remote: RemoteArticle,
  resumed: ResumedArticle,
  isPublishedOnMain: boolean,
): { resumed: ResumedArticle; merged: boolean; conflict?: MergeConflict } {
  if (!resumed.remoteChangedSinceEdit) {
    return { resumed, merged: false };
  }

  const outcome = mergeArticle({
    articleType,
    base: knownBase(resumed.baseBody, resumed.baseFrontmatterRaw),
    local: resumed,
    remote,
    isPublishedOnMain,
  });
  if (outcome.kind === "conflict") {
    return { resumed, merged: false, conflict: outcome };
  }

  return {
    merged: true,
    resumed: {
      ...outcome.content,
      baseRevision: remote.revision,
      baseBody: remote.body,
      baseFrontmatterRaw: remote.frontmatterRaw,
      hasUnsyncedChange: differsFromRemote(outcome.content, remote),
      remoteChangedSinceEdit: false,
    },
  };
}

async function fetchRemote(client: CmsRpcClient, id: string): Promise<RemoteArticle | null> {
  try {
    const res = await client.api.articles.item.$get({ query: { id } });
    if (!res.ok) {
      return null;
    }
    const doc = (await res.json()).data;
    return { body: doc.body, frontmatterRaw: doc.frontmatterRaw, revision: doc.revision };
  } catch {
    return null;
  }
}

/**
 * Keeps one open article in step between this device, the server and other tabs.
 *
 * State for rendering is returned as values. An async handler outlives the
 * render it started in, so it reads `current()` instead.
 */
export function useArticleSync({
  articleId,
  articleType,
  remote,
  client,
  syncTimings,
  remoteMissing,
  isPublishedOnMain,
  syncPausedReason,
  onResumed,
  onFrontmatterIssue,
  onUnsyncedChange,
  onRemoteSynced,
  onArticleRecreated,
  onAuthExpired,
  onFatalSyncError,
}: ArticleSyncOptions) {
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
  const isPublishedOnMainRef = useRef(isPublishedOnMain);
  isPublishedOnMainRef.current = isPublishedOnMain;
  const syncPausedReasonRef = useRef(syncPausedReason);
  syncPausedReasonRef.current = syncPausedReason;
  const onResumedRef = useRef(onResumed);
  onResumedRef.current = onResumed;

  const [resumed, setResumed] = useState<ResumedArticle | null>(null);
  const [frontmatterRaw, setFrontmatterRaw] = useState("");
  const [remoteFrontmatterRaw, setRemoteFrontmatterRaw] = useState(remote.frontmatterRaw);

  const latestContent = useRef<ArticleContent>({ body: "", frontmatterRaw: "" });
  const remoteRef = useRef<RemoteArticle>(remote);
  const baseRef = useRef<{ revision: string; body?: string; frontmatterRaw?: string }>({
    revision: remote.revision,
    body: remote.body,
    frontmatterRaw: remote.frontmatterRaw,
  });

  const [hasUnsyncedChange, setHasUnsyncedChange] = useState(false);
  const hasUnsyncedRef = useRef(false);
  const editedLocallyRef = useRef(false);
  const updateHasUnsynced = useCallback((next: boolean) => {
    hasUnsyncedRef.current = next;
    // A resolved unsynced change leaves nothing for this tab to claim, so a
    // stale local-edit flag must not claim again through a later adopt.
    if (!next) {
      editedLocallyRef.current = false;
    }
    setHasUnsyncedChange(next);
  }, []);

  const [saving, setSaving] = useState(false);
  const [localSavePending, setLocalSavePending] = useState(false);
  const localSavePendingRef = useRef(false);
  useEffect(() => {
    localSavePendingRef.current = localSavePending;
  }, [localSavePending]);
  const [lastRemoteSavedAt, setLastRemoteSavedAt] = useState<Date | null>(null);
  const savingInFlightRef = useRef(false);
  const queuedManualSaveRef = useRef(false);
  const consecutiveFailuresRef = useRef(0);

  const [storageProblem, setStorageProblem] = useState<"load" | "save" | null>(null);
  const clearSaveProblem = useCallback(() => {
    setStorageProblem((problem) => (problem === "save" ? null : problem));
  }, []);
  const [syncBlock, setSyncBlockState] = useState<SyncBlock | null>(null);
  const syncBlockRef = useRef<SyncBlock | null>(null);
  const updateSyncBlock = useCallback((next: SyncBlock | null) => {
    syncBlockRef.current = next;
    setSyncBlockState(next);
  }, []);

  const recreateRetryPendingRef = useRef(false);

  const [conflict, setConflictState] = useState<PendingConflict | null>(null);
  const conflictRef = useRef<PendingConflict | null>(null);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const remoteSeenDuringConflictRef = useRef<RemoteArticle | null>(null);
  const updateConflict = useCallback((next: PendingConflict | null) => {
    conflictRef.current = next;
    setConflictState(next);
    if (next === null) {
      remoteSeenDuringConflictRef.current = null;
    }
  }, []);

  const otherTabIdsRef = useRef<Set<string>>(new Set());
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

  // The one condition for announcing that this tab holds the article
  // (ADR-093): unsynced input made in this tab, and no other tab already
  // known to be editing.
  const claimsEditLock = useCallback(
    () => hasUnsyncedRef.current && editedLocallyRef.current && editingTabIdsRef.current.size === 0,
    [],
  );

  const { remoteSyncExtension, applyRemoteBody, applyingRemoteRef, runWhenNotComposing } =
    useRemoteEditorSync();

  // ADR-086 Decision 2: while another tab edits, this tab's document must not
  // change at all. The readOnly prop stops keyboard input, but programmatic
  // dispatches (toolbar commands, paste handlers) would still land, so user
  // transactions are filtered out here. Remote patches are marked
  // addToHistory=false by useRemoteEditorSync and must still land, or the
  // editor would keep showing the pre-lock remote text after unlocking.
  const otherTabEditBlockExtension = useMemo(
    () =>
      EditorState.transactionFilter.of((tr) => {
        if (!otherTabEditingRef.current || !tr.docChanged) {
          return tr;
        }
        if (tr.annotation(Transaction.addToHistory) === false) {
          return tr;
        }
        return [];
      }),
    [],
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

  const localWriteRef = useRef<Promise<boolean>>(Promise.resolve(true));

  const enqueueLocalWrite = useCallback((write: () => Promise<void>): Promise<boolean> => {
    const queued = localWriteRef.current.then(write, write).then(
      () => true,
      () => false,
    );
    localWriteRef.current = queued;
    return queued;
  }, []);
  const enqueueRecordEdit = useCallback(
    (
      editArticleId: string,
      content: ArticleContent,
      editRemote: RemoteArticle,
      baseRevision: string,
      baseContent?: ArticleContent,
    ): Promise<boolean> =>
      enqueueLocalWrite(() =>
        recordEdit(editArticleId, content, editRemote, baseRevision, baseContent),
      ),
    [enqueueLocalWrite],
  );
  const enqueueClearUnsynced = useCallback(
    (editArticleId: string): Promise<boolean> =>
      enqueueLocalWrite(() => clearUnsyncedChange(editArticleId)),
    [enqueueLocalWrite],
  );

  const flushRef = useRef<() => void>(() => {});
  flushRef.current = () => {
    clearLocalTimers();
    const edit = pendingEdit.current;
    if (!edit || otherTabEditingRef.current) {
      pendingEdit.current = null;
      return;
    }
    pendingEdit.current = null;

    void enqueueLocalWrite(async () => {
      try {
        await recordEdit(
          edit.articleId,
          edit.content,
          edit.remote,
          edit.baseRevision,
          edit.baseContent,
        );
      } catch (error) {
        // Put the edit back unless newer text replaced it, so the next flush
        // (typing, hiding the page) retries instead of losing it silently.
        pendingEdit.current ??= edit;
        setStorageProblem("save");
        setLocalSavePending(true);
        throw error;
      }
      clearSaveProblem();
      if (pendingEdit.current === null) {
        setLocalSavePending(false);
      }
    });
  };

  const tabSyncRef = useRef<TabSyncClient | null>(null);

  const scheduleRemoteSave = useCallback(() => {
    if (!clientRef.current || remoteMissingRef.current || syncPausedReasonRef.current !== null) {
      return;
    }
    if (!differsFromRemote(latestContent.current, remoteRef.current)) {
      clearRemoteTimers();
      return;
    }
    // A pending backoff owns the next attempt: reserving the ordinary delay
    // on top of it would discard the exponential delay and any Retry-After.
    // Editing back to the remote text clears the timers above, so scheduling
    // is possible again from there.
    if (backoffTimer.current !== undefined) {
      return;
    }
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

  const scheduleBackoffRetry = (retryAfterSeconds?: number) => {
    consecutiveFailuresRef.current += 1;
    const delay = computeRetryDelayMs(
      consecutiveFailuresRef.current,
      retryAfterSeconds,
      timingsRef.current.backoffInitialMs,
      timingsRef.current.backoffMaxMs,
    );
    updateSyncBlock({ kind: "unavailable" });
    backoffTimer.current = setTimeout(() => {
      backoffTimer.current = undefined;
      void saveToRemoteRef.current(false);
    }, delay);
  };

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
      isPublishedOnMainRef.current,
    );
    if (issue) {
      clearRemoteTimers();
      updateSyncBlock({ kind: "invalid-frontmatter", parts: { message: issue } });
      if (manual) {
        onFrontmatterIssue(
          checkDraftFrontmatter(
            articleType,
            latestContent.current.frontmatterRaw,
            remoteRef.current.frontmatterRaw,
            isPublishedOnMainRef.current,
          )[0]?.field,
        );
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
          const latest = await fetchRemote(activeClient, articleId);
          if (latest) {
            runWhenNotComposing(() => reconcileRef.current(latest));
          }
          return;
        }
        if (action.kind === "invalid-frontmatter") {
          updateSyncBlock({ kind: "invalid-frontmatter", parts: action.parts });
          if (manual && action.parts.code !== "PAYLOAD_TOO_LARGE") {
            onFrontmatterIssue(
              checkDraftFrontmatter(
                articleType,
                latestContent.current.frontmatterRaw,
                remoteRef.current.frontmatterRaw,
                isPublishedOnMainRef.current,
              )[0]?.field,
            );
          }
          return;
        }
        if (action.kind === "missing") {
          updateSyncBlock({ kind: "missing" });
          return;
        }
        if (action.kind === "fatal") {
          updateSyncBlock({ kind: "fatal", parts: action.parts });
          onFatalSyncError?.(action.code, action.parts);
          return;
        }

        scheduleBackoffRetry(action.retryAfterSeconds);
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
      setLastRemoteSavedAt(new Date());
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
        setLocalSavePending(false);
        const cleared = await enqueueClearUnsynced(articleId);
        if (!differsFromRemote(latestContent.current, nextRemote)) {
          updateHasUnsynced(false);
          onUnsyncedChange?.(articleId, false);
          if (cleared) {
            clearSaveProblem();
          }
        } else {
          pendingEdit.current = {
            articleId,
            content: latestContent.current,
            remote: nextRemote,
            baseRevision: savedDoc.revision,
            baseContent: { body: savedDoc.body, frontmatterRaw: savedDoc.frontmatterRaw },
          };
          flushRef.current();
        }
      }
    } catch {
      scheduleBackoffRetry();
    } finally {
      savingInFlightRef.current = false;
      setSaving(false);
      if (queuedManualSaveRef.current) {
        queuedManualSaveRef.current = false;
        if (differsFromRemote(latestContent.current, remoteRef.current)) {
          void saveToRemoteRef.current(true);
        }
      } else if (
        backoffTimer.current === undefined &&
        differsFromRemote(latestContent.current, remoteRef.current)
      ) {
        scheduleRemoteSave();
      }
    }
  };

  const adoptContentOnRemote = (content: ArticleContent, nextRemote: RemoteArticle): boolean => {
    remoteRef.current = nextRemote;
    setRemoteFrontmatterRaw(nextRemote.frontmatterRaw);
    baseRef.current = {
      revision: nextRemote.revision,
      body: nextRemote.body,
      frontmatterRaw: nextRemote.frontmatterRaw,
    };
    latestContent.current = content;
    setFrontmatterRaw(content.frontmatterRaw);
    applyRemoteBody(content.body);

    pendingEdit.current = {
      articleId,
      content,
      remote: nextRemote,
      baseRevision: nextRemote.revision,
      baseContent: { body: nextRemote.body, frontmatterRaw: nextRemote.frontmatterRaw },
    };
    setLocalSavePending(true);
    flushRef.current();

    const unsynced = differsFromRemote(content, nextRemote);
    updateHasUnsynced(unsynced);
    onUnsyncedChange?.(articleId, unsynced);
    return unsynced;
  };

  const enterConflict = useCallback(
    (hunkRemote: RemoteArticle, outcome: MergeConflict) => {
      // The stored record must hold the text the hunks came from, or the
      // resolution is dropped as stale when the article is reopened.
      flushRef.current();
      const pending = startConflict(latestContent.current, hunkRemote, outcome);

      clearRemoteTimers();
      updateConflict(pending);
      setConflictError(null);
      updateSyncBlock({ kind: "conflict" });
      void savePendingConflict(articleId, pending).catch(() => {});
    },
    [articleId, clearRemoteTimers, updateConflict, updateSyncBlock],
  );

  const reconcileRef = useRef<(nextRemote: RemoteArticle) => void>(() => {});
  reconcileRef.current = (nextRemote) => {
    const base = baseRef.current;
    const outcome = mergeArticle({
      articleType,
      base: knownBase(base.body, base.frontmatterRaw),
      local: latestContent.current,
      remote: nextRemote,
      isPublishedOnMain: isPublishedOnMainRef.current,
    });

    if (outcome.kind === "conflict") {
      remoteRef.current = nextRemote;
      setRemoteFrontmatterRaw(nextRemote.frontmatterRaw);
      enterConflict(nextRemote, outcome);
      return;
    }

    updateSyncBlock(null);
    if (adoptContentOnRemote(outcome.content, nextRemote)) {
      scheduleRemoteSave();
    }
  };

  const applyRemoteUpdate = useCallback(
    (nextRemote: RemoteArticle) => {
      // The hunks on screen stay tied to the remote they came from; a newer
      // remote is kept and merged into the resolution once it is made.
      if (conflictRef.current) {
        remoteSeenDuringConflictRef.current = nextRemote;
        return;
      }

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
        setLocalSavePending(false);
        clearLocalTimers();
        clearRemoteTimers();
        void enqueueClearUnsynced(articleId).then((cleared) => {
          if (cleared && !differsFromRemote(latestContent.current, remoteRef.current)) {
            clearSaveProblem();
          }
        });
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
        reconcileRef.current(nextRemote);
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
      clearSaveProblem,
      enqueueClearUnsynced,
      onUnsyncedChange,
      updateHasUnsynced,
      updateSyncBlock,
    ],
  );

  useEffect(() => {
    let cancelled = false;
    setResumed(null);
    updateSyncBlock(null);
    updateConflict(null);
    otherTabIdsRef.current.clear();
    editingTabIdsRef.current.clear();
    editedLocallyRef.current = false;
    syncTabFlags();
    consecutiveFailuresRef.current = 0;

    // Blocked site data rejects IndexedDB. The remote body is already in hand, so
    // the article stays editable instead of waiting.
    const loadLocal = loadUnsyncedChange(articleId).catch(() => {
      if (!cancelled) {
        setStorageProblem("load");
      }
      return undefined;
    });

    const loadConflict = loadPendingConflict(articleId).catch(() => undefined);

    void Promise.all([loadLocal, loadConflict]).then(([local, storedConflict]) => {
      if (cancelled) {
        return;
      }
      const initialRemote = remoteRef.current;
      const asStored = resumeArticle(initialRemote, local);
      const conflictInProgress =
        storedConflict && local && !differsFromRemote(storedConflict.local, asStored)
          ? storedConflict
          : undefined;
      if (storedConflict && !conflictInProgress) {
        void clearPendingConflict(articleId).catch(() => {});
      }

      const {
        resumed: next,
        merged,
        conflict: resumeConflict,
      } = conflictInProgress
        ? { resumed: asStored, merged: false }
        : mergeOnResume(articleType, initialRemote, asStored, isPublishedOnMainRef.current);
      if (merged && !otherTabEditingRef.current) {
        void enqueueRecordEdit(articleId, next, initialRemote, initialRemote.revision);
      }
      if (local && !next.hasUnsyncedChange) {
        void enqueueClearUnsynced(articleId);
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
      onResumedRef.current(next);

      if (otherTabIdsRef.current.size > 0) {
        tabSyncRef.current?.postPresence(articleId, claimsEditLock());
      }

      if (conflictInProgress) {
        // The hunks belong to the remote they were computed against, which
        // may be older than the one just loaded; saving then merges again.
        remoteRef.current = conflictInProgress.remote;
        updateConflict(conflictInProgress);
        updateSyncBlock({ kind: "conflict" });
      } else if (resumeConflict) {
        enterConflict(initialRemote, resumeConflict);
      } else if (next.hasUnsyncedChange) {
        const issue = formatFrontmatterIssue(
          articleType,
          next.frontmatterRaw,
          initialRemote.frontmatterRaw,
          isPublishedOnMainRef.current,
        );
        if (issue) {
          updateSyncBlock({ kind: "invalid-frontmatter", parts: { message: issue } });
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
    claimsEditLock,
    enqueueClearUnsynced,
    enqueueRecordEdit,
    enterConflict,
    onUnsyncedChange,
    scheduleRemoteSave,
    syncTabFlags,
    updateConflict,
    updateHasUnsynced,
    updateSyncBlock,
  ]);

  useEffect(() => {
    if (remoteMissing) {
      clearRemoteTimers();
      return;
    }
    if (
      recreateRetryPendingRef.current &&
      hasUnsyncedRef.current &&
      differsFromRemote(latestContent.current, remoteRef.current)
    ) {
      recreateRetryPendingRef.current = false;
      scheduleRemoteSave();
    }
  }, [clearRemoteTimers, remoteMissing, scheduleRemoteSave]);

  useEffect(() => {
    if (syncPausedReason === "auth") {
      clearRemoteTimers();
      updateSyncBlock({ kind: "auth" });
    } else if (syncPausedReason === "fatal") {
      clearRemoteTimers();
      if (syncBlockRef.current?.kind !== "fatal") {
        updateSyncBlock({
          kind: "fatal",
          parts: { message: "API 側のエラーにより同期を停止しています。" },
        });
      }
    }
  }, [clearRemoteTimers, syncPausedReason, updateSyncBlock]);

  useEffect(() => {
    if (!resumed) {
      return;
    }
    runWhenNotComposing(() => applyRemoteUpdate(remote));
  }, [applyRemoteUpdate, remote, resumed, runWhenNotComposing]);

  useEffect(() => {
    const holdEditLock = (tabId: string) => {
      const ownsArticle = claimsEditLock();
      if (ownsArticle && channel.tabId < tabId) {
        channel.postPresence(articleId, true);
        return;
      }

      editingTabIdsRef.current.set(tabId, Date.now());
      // ADR-086 Decision 2 replaces ADR-060 §5's "save the stopped tab's input
      // later": nothing is written to the shared record while the other tab
      // owns it, so the pending write is dropped. But input typed before the
      // lock was heard of is not discarded either — it stays on screen in the
      // read-only editor, and the banner above the body says it is not saved
      // yet and offers the copy-out, because the owning tab overwriting the
      // record (or this tab closing) would otherwise lose it silently.
      pendingEdit.current = null;
      clearLocalTimers();
      clearRemoteTimers();
    };

    // When the lock lifts without a synced remote from the owner (cleared,
    // closed, or a silent tab expiring), input this tab typed before yielding
    // is still only in memory — the copy-out banner is about to disappear with
    // the lock. Put it through the ordinary save flow now that this tab owns
    // the record again: device write first, then the remote auto-save.
    // (The synced path needs no such resume: applying the owner's remote
    // merges this tab's text and adopts the merged content instead.)
    const resumeYieldedInput = () => {
      syncTabFlags();
      if (!editedLocallyRef.current || otherTabEditingRef.current) {
        return;
      }
      const content = latestContent.current;
      const currentRemote = remoteRef.current;
      if (!differsFromRemote(content, currentRemote)) {
        return;
      }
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
      setLocalSavePending(true);
      flushRef.current();
      updateHasUnsynced(true);
      onUnsyncedChange?.(articleId, true);
      channel.postLocalEdit(articleId);
      const issue = formatFrontmatterIssue(
        articleType,
        content.frontmatterRaw,
        currentRemote.frontmatterRaw,
        isPublishedOnMainRef.current,
      );
      if (issue) {
        clearRemoteTimers();
        updateSyncBlock({ kind: "invalid-frontmatter", parts: { message: issue } });
      } else {
        if (syncBlockRef.current?.kind === "invalid-frontmatter") {
          updateSyncBlock(null);
        }
        scheduleRemoteSave();
      }
    };

    const releaseEditLock = (tabId: string) => {
      editingTabIdsRef.current.delete(tabId);
      resumeYieldedInput();
    };

    const channel = createTabSync((message) => {
      if (message.articleId !== articleId) {
        return;
      }
      if (message.type === "opened") {
        otherTabIdsRef.current.add(message.tabId);
        syncTabFlags();
        channel.postPresence(articleId, claimsEditLock());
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
        editingTabIdsRef.current.delete(message.tabId);
        syncTabFlags();
        setLastRemoteSavedAt(new Date());
        const syncedRemote = {
          body: message.doc.body,
          frontmatterRaw: message.doc.frontmatterRaw,
          revision: message.doc.revision,
        };
        onRemoteSynced?.(message.doc);
        runWhenNotComposing(() => {
          applyRemoteUpdate(syncedRemote);
        });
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
      const ownsArticle = claimsEditLock();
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
        resumeYieldedInput();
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
    claimsEditLock,
    clearLocalTimers,
    clearRemoteTimers,
    onRemoteSynced,
    onUnsyncedChange,
    runWhenNotComposing,
    scheduleRemoteSave,
    syncTabFlags,
    updateHasUnsynced,
    updateSyncBlock,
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

    document.addEventListener("visibilitychange", flushWhenHidden);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("online", retryUnavailableNow);
    return () => {
      document.removeEventListener("visibilitychange", flushWhenHidden);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("online", retryUnavailableNow);
      clearRemoteTimers();
      flushRef.current();
    };
  }, [articleId, clearRemoteTimers, retryUnavailableNow]);

  const current = () => ({
    content: latestContent.current,
    remote: remoteRef.current,
    hasUnsentEdits: differsFromRemote(latestContent.current, remoteRef.current),
    inConflict: conflictRef.current !== null,
    otherTabEditing: otherTabEditingRef.current,
  });

  const currentFrontmatterIssue = () =>
    formatFrontmatterIssue(
      articleType,
      latestContent.current.frontmatterRaw,
      remoteRef.current.frontmatterRaw,
      isPublishedOnMainRef.current,
    );

  /** Resolves to whether everything typed so far is on this device. */
  const saveToDevice = async (): Promise<boolean> => {
    flushRef.current();
    const written = await localWriteRef.current;
    const yieldedInputUnsaved =
      otherTabEditingRef.current &&
      localSavePendingRef.current &&
      differsFromRemote(latestContent.current, remoteRef.current);
    return !yieldedInputUnsaved && written && !pendingEdit.current;
  };

  const saveToServer = () => saveToRemoteRef.current(true);

  /** Returns the article after the edit, or null when the edit was not accepted. */
  const edit = (change: Partial<ArticleContent>): ArticleContent | null => {
    if (change.frontmatterRaw !== undefined) {
      setFrontmatterRaw(change.frontmatterRaw);
    }
    if (applyingRemoteRef.current || !resumed) {
      return null;
    }

    // ADR-086 Decision 2: while another tab edits, this tab accepts no input.
    // Body changes are already filtered out before reaching here; frontmatter
    // edits are turned back so nothing accumulates in memory to save later.
    // (This also guards against overwriting the owning tab's IndexedDB record.)
    if (otherTabEditingRef.current) {
      if (change.frontmatterRaw !== undefined) {
        setFrontmatterRaw(latestContent.current.frontmatterRaw);
      }
      pendingEdit.current = null;
      clearLocalTimers();
      clearRemoteTimers();
      return null;
    }

    const content = { ...latestContent.current, ...change };
    latestContent.current = content;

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

    setLocalSavePending(true);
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
      editedLocallyRef.current = true;
      tabSyncRef.current?.postLocalEdit(articleId);
      const issue = formatFrontmatterIssue(
        articleType,
        content.frontmatterRaw,
        currentRemote.frontmatterRaw,
        isPublishedOnMainRef.current,
      );
      if (issue) {
        clearRemoteTimers();
        updateSyncBlock({ kind: "invalid-frontmatter", parts: { message: issue } });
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

    return content;
  };

  const chooseConflictHunk = (field: ConflictField, hunkIndex: number, choice: HunkChoice) => {
    const current = conflictRef.current;
    if (!current) {
      return;
    }

    const next = chooseHunk(current, field, hunkIndex, choice);
    updateConflict(next);
    setConflictError(null);

    void savePendingConflict(articleId, next).catch(() => {});
  };

  /** Returns the text the article was resolved to, or null when it could not be resolved. */
  const resolveCurrentConflict = (): ArticleContent | null => {
    const pending = conflictRef.current;
    const resolved = pending ? resolveConflict(pending) : null;
    // The resolution could not be stored while another tab owns the record.
    if (!pending || !resolved || otherTabEditingRef.current) {
      return null;
    }

    const issue = formatFrontmatterIssue(
      articleType,
      resolved.frontmatterRaw,
      pending.remote.frontmatterRaw,
      isPublishedOnMainRef.current,
    );
    if (issue) {
      setConflictError(`Frontmatter に不備があります（${issue}）。`);
      return null;
    }

    const newerRemote = remoteSeenDuringConflictRef.current;
    void clearPendingConflict(articleId).catch(() => {});
    updateConflict(null);
    updateSyncBlock(null);
    const unsynced = adoptContentOnRemote(resolved, pending.remote);
    if (unsynced) {
      editedLocallyRef.current = true;
    }

    if (newerRemote && newerRemote.revision !== pending.remote.revision) {
      reconcileRef.current(newerRemote);
    } else if (unsynced) {
      void saveToRemoteRef.current(true);
    }

    return resolved;
  };

  /** Resolves to false, with nothing discarded, when this device could not clear its copy. */
  const discardLocalEdits = async (): Promise<boolean> => {
    const wasMissing = remoteMissingRef.current || syncBlockRef.current?.kind === "missing";
    pendingEdit.current = null;
    clearLocalTimers();
    clearRemoteTimers();
    const cleared = await enqueueClearUnsynced(articleId);
    if (!cleared) {
      const base = baseRef.current;
      pendingEdit.current = {
        articleId,
        content: latestContent.current,
        remote: remoteRef.current,
        baseRevision: base.revision,
        ...(base.body !== undefined && base.frontmatterRaw !== undefined
          ? { baseContent: { body: base.body, frontmatterRaw: base.frontmatterRaw } }
          : {}),
      };
      setStorageProblem("save");
      setLocalSavePending(true);
      return false;
    }
    updateConflict(null);
    void clearPendingConflict(articleId).catch(() => {});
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
    clearSaveProblem();
    setLocalSavePending(false);
    updateSyncBlock(wasMissing ? { kind: "missing" } : null);
    tabSyncRef.current?.postCleared(articleId);
    onUnsyncedChange?.(articleId, false);
    return true;
  };

  /** Resolves to the message to show when the article could not be recreated. */
  const recreateArticle = async (
    type: CreatableArticleType,
    slug: string,
  ): Promise<string | null> => {
    const activeClient = clientRef.current;
    if (!activeClient) {
      return null;
    }

    try {
      const createRes = await activeClient.api.articles.$post({
        json: { type, slug },
      });
      if (!createRes.ok) {
        const parsed = await parseApiErrorResponse(createRes);
        return describeCreateError(parsed.code, type, slug, formatApiErrorDisplay(parsed));
      }

      const created = (await createRes.json()).data;
      const frontmatterToMove = latestContent.current.frontmatterRaw;
      let nextFrontmatter = frontmatterToMove;
      if (defaultSlugOf(articleId, nextFrontmatter) !== slug) {
        try {
          nextFrontmatter = editFrontmatterField(nextFrontmatter, "slug", slug);
        } catch {}
      }

      let finalDoc = created;
      let editsLeftUnsynced = false;
      if (
        latestContent.current.body !== created.body ||
        nextFrontmatter !== created.frontmatterRaw
      ) {
        try {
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
            editsLeftUnsynced = true;
          }
        } catch {
          editsLeftUnsynced = true;
        }
        if (editsLeftUnsynced) {
          const contentToRecord = latestContent.current;
          const recorded = await enqueueRecordEdit(
            created.id,
            { body: contentToRecord.body, frontmatterRaw: nextFrontmatter },
            {
              body: created.body,
              frontmatterRaw: created.frontmatterRaw,
              revision: created.revision,
            },
            created.revision,
          );
          if (!recorded) {
            setStorageProblem("save");
          } else if (
            latestContent.current === contentToRecord &&
            contentToRecord.frontmatterRaw === frontmatterToMove
          ) {
            clearSaveProblem();
            setLocalSavePending(false);
          }
        }
      }

      pendingEdit.current = null;
      clearLocalTimers();
      clearRemoteTimers();
      let cleared = false;
      if (!editsLeftUnsynced || created.id !== articleId) {
        cleared = await enqueueClearUnsynced(articleId);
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
      if (editsLeftUnsynced) {
        updateHasUnsynced(true);
        onUnsyncedChange?.(created.id, true);
        if (created.id !== articleId) {
          onUnsyncedChange?.(articleId, false);
        }
        recreateRetryPendingRef.current = true;
        scheduleRemoteSave();
      } else {
        updateHasUnsynced(false);
        onUnsyncedChange?.(articleId, false);
        if (cleared) {
          clearSaveProblem();
          setLocalSavePending(false);
        }
      }
      onArticleRecreated?.(finalDoc);
      return null;
    } catch {
      return NETWORK_ERROR_MESSAGE;
    }
  };

  const dropLocalCopy = (): Promise<boolean> => {
    pendingEdit.current = null;
    clearLocalTimers();
    clearRemoteTimers();
    updateConflict(null);
    void clearPendingConflict(articleId).catch(() => {});
    // The queued clear runs after any write still in flight, which would
    // otherwise land after it and bring the text back on reopen.
    return enqueueClearUnsynced(articleId);
  };

  const markLocalCopyDropped = () => {
    updateHasUnsynced(false);
    tabSyncRef.current?.postCleared(articleId);
    onUnsyncedChange?.(articleId, false);
  };

  /** Resolves to false, still unsynced, when this device could not clear its copy. */
  const dropAfterDraftDiscard = async (): Promise<boolean> => {
    const cleared = await dropLocalCopy();
    if (!cleared) {
      return false;
    }
    clearSaveProblem();
    setLocalSavePending(false);
    markLocalCopyDropped();
    return true;
  };

  const dropAfterDelete = async (): Promise<void> => {
    // The article is already deleted on GitHub, so a failed local clear must
    // not turn the successful delete into a reported failure.
    const cleared = await dropLocalCopy();
    if (cleared) {
      clearSaveProblem();
    }
    markLocalCopyDropped();
  };

  const mergeLatestRemote = async (): Promise<void> => {
    const latest = clientRef.current && (await fetchRemote(clientRef.current, articleId));
    if (latest) {
      runWhenNotComposing(() => reconcileRef.current(latest));
    }
  };

  /** Resolves to false when the latest article could not be fetched. */
  const showLatestRemote = async (): Promise<boolean> => {
    const latest = clientRef.current && (await fetchRemote(clientRef.current, articleId));
    if (!latest) {
      return false;
    }
    applyRemoteUpdate(latest);
    return true;
  };

  const adoptRestored = (replacedRevision: string, doc: ArticleDocument) => {
    if (remoteRef.current.revision !== replacedRevision) {
      return;
    }
    applyRemoteUpdate({
      body: doc.body,
      frontmatterRaw: doc.frontmatterRaw,
      revision: doc.revision,
    });
    tabSyncRef.current?.postSynced(doc);
    onRemoteSynced?.(doc);
  };

  return {
    resumed,
    frontmatterRaw,
    remoteFrontmatterRaw,
    hasUnsyncedChange,
    localSavePending,
    saving,
    lastRemoteSavedAt,
    storageProblem,
    syncBlock,
    conflict,
    conflictError,
    otherTabOpen,
    otherTabEditing,
    otherTabEditBlockExtension,
    remoteSyncExtension,
    current,
    currentFrontmatterIssue,
    edit,
    saveToDevice,
    saveToServer,
    chooseConflictHunk,
    resolveCurrentConflict,
    discardLocalEdits,
    recreateArticle,
    dropAfterDraftDiscard,
    dropAfterDelete,
    mergeLatestRemote,
    showLatestRemote,
    adoptRestored,
  };
}
