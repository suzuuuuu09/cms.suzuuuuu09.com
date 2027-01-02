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
import { acquireArticleLock } from "@/lib/article-lock";
import { defaultSlugOf, describeCreateError } from "@/lib/article-creation";
import {
  type ConflictField,
  chooseHunk,
  clearPendingConflict,
  type HunkChoice,
  knownBase,
  loadPendingConflict,
  type MergeConflict,
  mergeArticle,
  mergeOnResume,
  type PendingConflict,
  resolveConflict,
  savePendingConflict,
  startConflict,
} from "@/lib/article-merge";
import { useRemoteEditorSync } from "@/lib/remote-editor-sync";
import { classifySyncError, computeRetryDelayMs, parseApiErrorResponse } from "@/lib/sync-polling";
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
  SAVE_TIMEOUT_MS,
  type SendingSnapshot,
  stripSendingAutosave,
} from "@/lib/unsynced-changes";

export const LOCAL_SAVE_DELAY_MS = 300;
const LOCAL_SAVE_MAX_WAIT_MS = 1_000;
const REMOTE_SAVE_DELAY_MS = 1_000;
const REMOTE_SAVE_MAX_WAIT_MS = 10_000;
const REMOTE_BACKOFF_INITIAL_MS = 2_000;
const REMOTE_BACKOFF_MAX_MS = 60_000;
const LOCK_WAIT_NOTICE_MS = 300;
const COMPOSITION_RETRY_MS = 100;
const PRESENCE_INTERVAL_MS = 30_000;

export interface SyncTimings {
  localSaveDelayMs: number;
  localSaveMaxWaitMs: number;
  remoteSaveDelayMs: number;
  remoteSaveMaxWaitMs: number;
  backoffInitialMs: number;
  backoffMaxMs: number;
  saveTimeoutMs: number;
}

const DEFAULT_SYNC_TIMINGS: SyncTimings = {
  localSaveDelayMs: LOCAL_SAVE_DELAY_MS,
  localSaveMaxWaitMs: LOCAL_SAVE_MAX_WAIT_MS,
  remoteSaveDelayMs: REMOTE_SAVE_DELAY_MS,
  remoteSaveMaxWaitMs: REMOTE_SAVE_MAX_WAIT_MS,
  backoffInitialMs: REMOTE_BACKOFF_INITIAL_MS,
  backoffMaxMs: REMOTE_BACKOFF_MAX_MS,
  saveTimeoutMs: SAVE_TIMEOUT_MS,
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
  onEditable?: () => void;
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

async function fetchRemote(
  client: CmsRpcClient,
  id: string,
  timeoutMs: number,
): Promise<RemoteArticle | null> {
  try {
    const res = await client.api.articles.item.$get(
      { query: { id } },
      { init: { signal: AbortSignal.timeout(timeoutMs) } },
    );
    if (!res.ok) {
      return null;
    }
    const doc = (await res.json()).data;
    return { body: doc.body, frontmatterRaw: doc.frontmatterRaw, revision: doc.revision };
  } catch {
    return null;
  }
}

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
  onEditable,
  onFatalSyncError,
}: ArticleSyncOptions) {
  const timings = useMemo<SyncTimings>(
    () => ({ ...DEFAULT_SYNC_TIMINGS, ...syncTimings }),
    [syncTimings],
  );
  const timingsRef = useRef(timings);
  timingsRef.current = timings;

  const activeArticleIdRef = useRef(articleId);
  activeArticleIdRef.current = articleId;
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
  const onEditableRef = useRef(onEditable);
  onEditableRef.current = onEditable;

  const [resumed, setResumed] = useState<ResumedArticle | null>(null);
  const resumedRef = useRef<ResumedArticle | null>(null);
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
  const updateHasUnsynced = useCallback((next: boolean) => {
    hasUnsyncedRef.current = next;
    setHasUnsyncedChange(next);
  }, []);

  const [saving, setSaving] = useState(false);
  const [localSavePending, setLocalSavePending] = useState(false);
  const [lastRemoteSavedAt, setLastRemoteSavedAt] = useState<Date | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const lastSaveSucceededRef = useRef(false);
  const sendingRef = useRef<SendingSnapshot | null>(null);
  const sendingArticleIdRef = useRef<string | null>(null);
  const keepVersionRef = useRef(false);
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
  const pendingConflictRemainsRef = useRef<Set<string>>(new Set());
  const updateConflict = useCallback((next: PendingConflict | null) => {
    conflictRef.current = next;
    setConflictState(next);
    if (next === null) {
      remoteSeenDuringConflictRef.current = null;
    }
  }, []);

  const otherTabIdsRef = useRef<Set<string>>(new Set());
  const [otherTabOpen, setOtherTabOpen] = useState(false);
  const [otherTabEditing, setOtherTabEditing] = useState(false);
  const heldLocksRef = useRef<Map<string, () => void>>(new Map());
  const lockHoldCountRef = useRef(0);
  const lockEpochRef = useRef(0);
  const lockAbortRef = useRef<AbortController | null>(null);
  const lockWaitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const acquiringLockRef = useRef(false);
  const editableRef = useRef(false);

  const syncOtherTabOpen = useCallback(() => {
    setOtherTabOpen(otherTabIdsRef.current.size > 0);
  }, []);

  const {
    remoteSyncExtension,
    applyRemoteBody,
    applyingRemoteRef,
    runWhenNotComposing,
    isComposing,
  } = useRemoteEditorSync();

  // Remote patches are marked addToHistory=false by useRemoteEditorSync and
  // must land even while read-only so the editor stays up to date.
  const otherTabEditBlockExtension = useMemo(
    () =>
      EditorState.transactionFilter.of((tr) => {
        if (editableRef.current || !tr.docChanged) {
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
    autosave: boolean;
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

  const enqueueLocalWrite = useCallback(
    (
      write: () => Promise<void>,
      targetArticleId = activeArticleIdRef.current,
      allowWithoutLock = false,
    ): Promise<boolean> => {
      if (!allowWithoutLock && !heldLocksRef.current.has(targetArticleId)) {
        return Promise.resolve(false);
      }
      const queued = localWriteRef.current.then(write, write).then(
        () => true,
        () => false,
      );
      localWriteRef.current = queued;
      return queued;
    },
    [],
  );

  const dropSending = useCallback((landed: boolean, only?: SendingSnapshot) => {
    const sent = sendingRef.current;
    if (only && sent !== only) {
      return;
    }
    if (!landed && sent && !sent.autosave) {
      if (sendingArticleIdRef.current === activeArticleIdRef.current) {
        keepVersionRef.current = true;
      }
      if (pendingEdit.current && pendingEdit.current.articleId === sendingArticleIdRef.current) {
        pendingEdit.current.autosave = false;
      }
    }
    sendingRef.current = null;
    sendingArticleIdRef.current = null;
  }, []);

  const enqueueRecordEdit = useCallback(
    (
      editArticleId: string,
      content: ArticleContent,
      editRemote: RemoteArticle,
      baseRevision: string,
      baseContent?: ArticleContent,
      sending?: SendingSnapshot,
      allowWithoutLock = false,
      autosave = false,
    ): Promise<boolean> =>
      enqueueLocalWrite(
        () =>
          recordEdit(
            editArticleId,
            content,
            editRemote,
            baseRevision,
            baseContent,
            sending,
            autosave,
          ),
        editArticleId,
        allowWithoutLock,
      ),
    [enqueueLocalWrite],
  );

  const enqueueClearUnsynced = useCallback(
    (editArticleId: string): Promise<boolean> =>
      enqueueLocalWrite(async () => {
        if (pendingConflictRemainsRef.current.has(editArticleId)) {
          try {
            await clearPendingConflict(editArticleId);
            pendingConflictRemainsRef.current.delete(editArticleId);
          } catch (error) {
            setStorageProblem("save");
            throw error;
          }
        }
        await clearUnsyncedChange(editArticleId);
      }, editArticleId),
    [enqueueLocalWrite],
  );

  const enqueueSavePendingConflict = useCallback(
    (targetArticleId: string, pending: PendingConflict): Promise<boolean> =>
      enqueueLocalWrite(async () => {
        try {
          await savePendingConflict(targetArticleId, pending);
        } catch (error) {
          setStorageProblem("save");
          throw error;
        }
        if (pendingEdit.current === null) {
          clearSaveProblem();
        }
      }, targetArticleId),
    [clearSaveProblem, enqueueLocalWrite],
  );

  const flushRef = useRef<(onWritten?: (ok: boolean) => void) => void>(() => {});
  flushRef.current = (onWritten) => {
    clearLocalTimers();
    const edit = pendingEdit.current;
    if (!edit) {
      onWritten?.(true);
      return;
    }
    if (!heldLocksRef.current.has(edit.articleId)) {
      pendingEdit.current = null;
      onWritten?.(false);
      return;
    }
    pendingEdit.current = null;
    const sending =
      sendingRef.current !== null && sendingArticleIdRef.current === edit.articleId
        ? sendingRef.current
        : undefined;

    void enqueueLocalWrite(async () => {
      try {
        await recordEdit(
          edit.articleId,
          edit.content,
          edit.remote,
          edit.baseRevision,
          edit.baseContent,
          sending,
          edit.autosave,
        );
      } catch (error) {
        pendingEdit.current ??= edit;
        setStorageProblem("save");
        setLocalSavePending(true);
        onWritten?.(false);
        throw error;
      }
      onWritten?.(true);
      clearSaveProblem();
      if (pendingEdit.current === null) {
        setLocalSavePending(false);
      }
    }, edit.articleId);
  };

  const recordKeepVersion = useCallback(() => {
    if (
      !differsFromRemote(latestContent.current, remoteRef.current) &&
      sendingRef.current === null
    ) {
      return;
    }
    keepVersionRef.current = true;
    const base = baseRef.current;
    const content = latestContent.current;
    const currentRemote = remoteRef.current;
    const sendingForRecord = sendingRef.current
      ? stripSendingAutosave(sendingRef.current)
      : undefined;
    const edit = {
      articleId,
      content,
      remote: currentRemote,
      baseRevision: base.revision,
      ...(base.body !== undefined && base.frontmatterRaw !== undefined
        ? { baseContent: { body: base.body, frontmatterRaw: base.frontmatterRaw } }
        : {}),
      autosave: false,
    };
    pendingEdit.current = null;
    clearLocalTimers();
    void enqueueLocalWrite(async () => {
      try {
        await recordEdit(
          articleId,
          content,
          currentRemote,
          base.revision,
          knownBase(base.body, base.frontmatterRaw),
          sendingForRecord,
          false,
        );
      } catch (error) {
        pendingEdit.current ??= edit;
        setStorageProblem("save");
        setLocalSavePending(true);
        throw error;
      }
      if (pendingEdit.current === null) {
        clearSaveProblem();
        setLocalSavePending(false);
      }
    }, articleId);
  }, [articleId, clearLocalTimers, clearSaveProblem, enqueueLocalWrite]);

  const tabSyncRef = useRef<TabSyncClient | null>(null);

  const canReleaseLock = useCallback(
    () =>
      lockHoldCountRef.current === 0 &&
      !hasUnsyncedRef.current &&
      !differsFromRemote(latestContent.current, remoteRef.current) &&
      inFlightRef.current === null &&
      sendingRef.current === null &&
      pendingEdit.current === null &&
      conflictRef.current === null,
    [],
  );

  const releaseLockIfHiddenAndCleanRef = useRef<() => void>(() => {});
  releaseLockIfHiddenAndCleanRef.current = () => {
    const targetId = activeArticleIdRef.current;
    const currentRelease = heldLocksRef.current.get(targetId);
    if (document.visibilityState !== "hidden" || !currentRelease || !canReleaseLock()) {
      return;
    }
    editableRef.current = false;
    void localWriteRef.current.then(() => {
      if (
        heldLocksRef.current.get(targetId) === currentRelease &&
        document.visibilityState === "hidden" &&
        canReleaseLock()
      ) {
        heldLocksRef.current.delete(targetId);
        currentRelease();
        tabSyncRef.current?.postCleared(targetId);
      } else if (
        heldLocksRef.current.get(targetId) === currentRelease &&
        resumedRef.current !== null
      ) {
        editableRef.current = true;
      }
    });
  };

  const keepLock = useCallback((): (() => void) => {
    const epoch = lockEpochRef.current;
    lockHoldCountRef.current += 1;
    let released = false;
    return () => {
      if (released || lockEpochRef.current !== epoch) {
        return;
      }
      released = true;
      lockHoldCountRef.current = Math.max(0, lockHoldCountRef.current - 1);
      if (lockHoldCountRef.current === 0) {
        releaseLockIfHiddenAndCleanRef.current();
      }
    };
  }, []);

  const scheduleRemoteSave = useCallback(() => {
    if (!clientRef.current || remoteMissingRef.current || syncPausedReasonRef.current !== null) {
      return;
    }
    if (
      sendingRef.current === null &&
      !differsFromRemote(latestContent.current, remoteRef.current)
    ) {
      clearRemoteTimers();
      return;
    }
    if (backoffTimer.current !== undefined) {
      return;
    }
    const block = syncBlockRef.current;
    if (!editableRef.current || (block !== null && block.kind !== "unavailable")) {
      return;
    }

    clearTimeout(remoteSaveTimer.current);
    const attemptWhenReady = () => {
      if (isComposing()) {
        remoteSaveTimer.current = setTimeout(attemptWhenReady, COMPOSITION_RETRY_MS);
        return;
      }
      void saveToRemoteRef.current(false);
    };
    remoteSaveTimer.current = setTimeout(attemptWhenReady, timingsRef.current.remoteSaveDelayMs);
    if (remoteSaveMaxTimer.current === undefined) {
      remoteSaveMaxTimer.current = setTimeout(
        () => void saveToRemoteRef.current(false),
        timingsRef.current.remoteSaveMaxWaitMs,
      );
    }
  }, [clearRemoteTimers, isComposing]);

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
    const targetId = articleId;
    if (!activeClient || remoteMissingRef.current || !editableRef.current) {
      lastSaveSucceededRef.current = false;
      return;
    }

    const currentBlock = syncBlockRef.current;
    if (
      syncPausedReasonRef.current === "fatal" ||
      currentBlock?.kind === "conflict" ||
      currentBlock?.kind === "fatal" ||
      currentBlock?.kind === "missing"
    ) {
      lastSaveSucceededRef.current = false;
      return;
    }

    const isResend = sendingRef.current !== null;
    if (!isResend) {
      const issue = formatFrontmatterIssue(
        articleType,
        latestContent.current.frontmatterRaw,
        remoteRef.current.frontmatterRaw,
        isPublishedOnMainRef.current,
      );
      if (issue) {
        if (manual) {
          recordKeepVersion();
        }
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
        lastSaveSucceededRef.current = false;
        return;
      }

      if (!differsFromRemote(latestContent.current, remoteRef.current)) {
        clearRemoteTimers();
        lastSaveSucceededRef.current = true;
        return;
      }
    }

    if (!manual) {
      if (
        syncPausedReasonRef.current === "auth" ||
        (currentBlock !== null && currentBlock.kind !== "unavailable")
      ) {
        lastSaveSucceededRef.current = false;
        return;
      }
    }

    if (inFlightRef.current !== null) {
      if (manual) {
        recordKeepVersion();
      }
      return;
    }

    if (manual && (isResend || differsFromRemote(latestContent.current, remoteRef.current))) {
      keepVersionRef.current = true;
    }
    let snapshot: SendingSnapshot;
    let shouldRecordSnapshot = false;
    if (sendingRef.current !== null) {
      const existing = sendingRef.current;
      if (keepVersionRef.current) {
        snapshot = stripSendingAutosave(existing);
        shouldRecordSnapshot = existing.autosave === true || manual;
        if (!differsFromRemote(latestContent.current, existing)) {
          keepVersionRef.current = false;
        }
      } else {
        snapshot = existing;
      }
    } else {
      const autosave = !keepVersionRef.current;
      snapshot = {
        body: latestContent.current.body,
        frontmatterRaw: latestContent.current.frontmatterRaw,
        revision: remoteRef.current.revision,
        ...(autosave ? { autosave: true as const } : {}),
      };
      keepVersionRef.current = false;
      shouldRecordSnapshot = true;
    }
    sendingRef.current = snapshot;
    sendingArticleIdRef.current = targetId;
    clearRemoteTimers();
    setSaving(true);
    lastSaveSucceededRef.current = false;

    if (shouldRecordSnapshot || pendingEdit.current !== null) {
      const base = baseRef.current;
      const clearedPending = pendingEdit.current;
      const contentToWrite = clearedPending?.content ?? latestContent.current;
      const editRemote = clearedPending?.remote ?? remoteRef.current;
      const editBaseRevision = clearedPending?.baseRevision ?? base.revision;
      const editBaseContent =
        clearedPending?.baseContent ?? knownBase(base.body, base.frontmatterRaw);
      const recordAutosave =
        !keepVersionRef.current &&
        (Boolean(snapshot.autosave) || differsFromRemote(contentToWrite, snapshot));
      pendingEdit.current = null;
      clearLocalTimers();
      void enqueueLocalWrite(async () => {
        try {
          await recordEdit(
            targetId,
            contentToWrite,
            editRemote,
            editBaseRevision,
            editBaseContent,
            snapshot,
            recordAutosave,
          );
        } catch (error) {
          if (clearedPending) {
            pendingEdit.current ??= clearedPending;
            setLocalSavePending(true);
          }
          setStorageProblem("save");
          throw error;
        }
        if (pendingEdit.current === null) {
          clearSaveProblem();
          setLocalSavePending(false);
        }
      }, targetId);
    }

    let patchPromise: Promise<void> | undefined;
    patchPromise = (async () => {
      try {
        const res = await activeClient.api.articles.item.$patch(
          {
            json: {
              id: targetId,
              revision: snapshot.revision,
              body: snapshot.body,
              frontmatterRaw: snapshot.frontmatterRaw,
              ...(snapshot.autosave ? { autosave: true } : {}),
            },
          },
          { init: { signal: AbortSignal.timeout(timingsRef.current.saveTimeoutMs) } },
        );

        const isCurrentArticle = activeArticleIdRef.current === targetId;

        if (!res.ok) {
          const action = classifySyncError(await parseApiErrorResponse(res));
          if (action.kind === "conflict") {
            if (!isCurrentArticle) {
              return;
            }
            updateSyncBlock({ kind: "conflict" });
            const latest = await fetchRemote(
              activeClient,
              targetId,
              timingsRef.current.saveTimeoutMs,
            );
            if (activeArticleIdRef.current !== targetId) {
              return;
            }
            if (latest) {
              runWhenNotComposing(() => reconcileRef.current(latest));
            } else {
              scheduleBackoffRetry();
            }
            return;
          }

          dropSending(false, snapshot);

          if (!isCurrentArticle) {
            return;
          }

          if (!differsFromRemote(latestContent.current, remoteRef.current)) {
            pendingEdit.current = null;
            clearLocalTimers();
            const cleared = await enqueueClearUnsynced(targetId);
            if (activeArticleIdRef.current !== targetId) {
              return;
            }
            if (!differsFromRemote(latestContent.current, remoteRef.current)) {
              if (cleared) {
                keepVersionRef.current = false;
                setLocalSavePending(false);
                updateHasUnsynced(false);
                onUnsyncedChange?.(targetId, false);
                clearSaveProblem();
              } else if (!pendingConflictRemainsRef.current.has(targetId)) {
                const base = baseRef.current;
                pendingEdit.current ??= {
                  articleId: targetId,
                  content: latestContent.current,
                  remote: remoteRef.current,
                  baseRevision: base.revision,
                  ...(base.body !== undefined && base.frontmatterRaw !== undefined
                    ? { baseContent: { body: base.body, frontmatterRaw: base.frontmatterRaw } }
                    : {}),
                  autosave: !keepVersionRef.current,
                };
                setStorageProblem("save");
                setLocalSavePending(true);
              }
              if (action.kind === "unavailable") {
                if (
                  syncBlockRef.current?.kind === "unavailable" ||
                  syncBlockRef.current?.kind === "invalid-frontmatter"
                ) {
                  updateSyncBlock(null);
                }
                return;
              }
            }
          } else if (pendingEdit.current === null) {
            const curBase = baseRef.current;
            void enqueueRecordEdit(
              targetId,
              latestContent.current,
              remoteRef.current,
              curBase.revision,
              knownBase(curBase.body, curBase.frontmatterRaw),
              undefined,
              false,
              !keepVersionRef.current,
            );
          }

          if (action.kind === "auth") {
            updateSyncBlock({ kind: "auth" });
            onAuthExpired?.();
            return;
          }
          if (action.kind === "invalid-frontmatter") {
            if (
              isResend &&
              action.parts.code !== "PAYLOAD_TOO_LARGE" &&
              latestContent.current.frontmatterRaw !== snapshot.frontmatterRaw &&
              !formatFrontmatterIssue(
                articleType,
                latestContent.current.frontmatterRaw,
                remoteRef.current.frontmatterRaw,
                isPublishedOnMainRef.current,
              )
            ) {
              updateSyncBlock(null);
              scheduleRemoteSave();
              return;
            }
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
        dropSending(true, snapshot);

        if (!isCurrentArticle) {
          return;
        }

        consecutiveFailuresRef.current = 0;
        lastSaveSucceededRef.current = true;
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
        tabSyncRef.current?.postSynced(savedDoc);
        onRemoteSynced?.(savedDoc);

        if (differsFromRemote(latestContent.current, nextRemote)) {
          pendingEdit.current = {
            articleId: targetId,
            content: latestContent.current,
            remote: nextRemote,
            baseRevision: savedDoc.revision,
            baseContent: { body: savedDoc.body, frontmatterRaw: savedDoc.frontmatterRaw },
            autosave: !keepVersionRef.current,
          };
          flushRef.current();
        } else {
          keepVersionRef.current = false;
          pendingEdit.current = null;
          setLocalSavePending(false);
          const cleared = await enqueueClearUnsynced(targetId);
          if (!differsFromRemote(latestContent.current, nextRemote)) {
            if (!pendingConflictRemainsRef.current.has(targetId)) {
              updateHasUnsynced(false);
              onUnsyncedChange?.(targetId, false);
            }
            if (cleared) {
              clearSaveProblem();
            }
          } else {
            pendingEdit.current = {
              articleId: targetId,
              content: latestContent.current,
              remote: nextRemote,
              baseRevision: savedDoc.revision,
              baseContent: { body: savedDoc.body, frontmatterRaw: savedDoc.frontmatterRaw },
              autosave: !keepVersionRef.current,
            };
            flushRef.current();
          }
        }
      } catch {
        if (activeArticleIdRef.current === targetId) {
          scheduleBackoffRetry();
        }
      } finally {
        if (inFlightRef.current === patchPromise) {
          inFlightRef.current = null;
        }
        if (activeArticleIdRef.current === targetId) {
          setSaving(false);
          if (
            backoffTimer.current === undefined &&
            (differsFromRemote(latestContent.current, remoteRef.current) ||
              sendingRef.current !== null)
          ) {
            scheduleRemoteSave();
          }
          releaseLockIfHiddenAndCleanRef.current();
        }
      }
    })();

    inFlightRef.current = patchPromise;
    await patchPromise;
  };

  const adoptContentOnRemote = (
    content: ArticleContent,
    nextRemote: RemoteArticle,
    onWritten?: (ok: boolean) => void,
  ): boolean => {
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

    const unsynced = differsFromRemote(content, nextRemote);
    if (!unsynced) {
      keepVersionRef.current = false;
    }
    pendingEdit.current = {
      articleId,
      content,
      remote: nextRemote,
      baseRevision: nextRemote.revision,
      baseContent: { body: nextRemote.body, frontmatterRaw: nextRemote.frontmatterRaw },
      autosave: !keepVersionRef.current,
    };
    setLocalSavePending(true);
    flushRef.current(onWritten);

    updateHasUnsynced(unsynced);
    onUnsyncedChange?.(articleId, unsynced);
    return unsynced;
  };

  const enterConflict = useCallback(
    (hunkRemote: RemoteArticle, outcome: MergeConflict) => {
      keepVersionRef.current = true;
      if (pendingEdit.current) {
        pendingEdit.current.autosave = false;
        flushRef.current();
      } else {
        recordKeepVersion();
      }
      const pending = startConflict(
        latestContent.current,
        hunkRemote,
        outcome,
        baseRef.current.revision,
      );

      clearRemoteTimers();
      pendingConflictRemainsRef.current.add(articleId);
      updateConflict(pending);
      setConflictError(null);
      updateSyncBlock({ kind: "conflict" });
      void enqueueSavePendingConflict(articleId, pending);
    },
    [
      articleId,
      clearRemoteTimers,
      enqueueSavePendingConflict,
      recordKeepVersion,
      updateConflict,
      updateSyncBlock,
    ],
  );

  const reconcileRef = useRef<(nextRemote: RemoteArticle) => void>(() => {});
  reconcileRef.current = (nextRemote) => {
    const sent = sendingRef.current;
    const sentLanded =
      sent !== null &&
      sent.body === nextRemote.body &&
      sent.frontmatterRaw === nextRemote.frontmatterRaw;
    dropSending(sentLanded);

    const outcome = sentLanded
      ? { kind: "merged" as const, content: latestContent.current }
      : mergeArticle({
          articleType,
          base: knownBase(baseRef.current.body, baseRef.current.frontmatterRaw),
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

    clearTimeout(backoffTimer.current);
    backoffTimer.current = undefined;
    consecutiveFailuresRef.current = 0;
    updateSyncBlock(null);
    if (adoptContentOnRemote(outcome.content, nextRemote)) {
      scheduleRemoteSave();
    }
  };

  const applyRemoteUpdate = useCallback(
    (nextRemote: RemoteArticle) => {
      if (!editableRef.current) {
        remoteRef.current = nextRemote;
        setRemoteFrontmatterRaw(nextRemote.frontmatterRaw);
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
        return;
      }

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
        dropSending(true);
        keepVersionRef.current = false;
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
        updateSyncBlock(null);
        const hadPendingConflict = pendingConflictRemainsRef.current.has(articleId);
        if (!hadPendingConflict) {
          updateHasUnsynced(false);
          onUnsyncedChange?.(articleId, false);
        }
        void enqueueClearUnsynced(articleId).then((cleared) => {
          if (
            activeArticleIdRef.current !== articleId ||
            differsFromRemote(latestContent.current, remoteRef.current)
          ) {
            return;
          }
          if (cleared) {
            clearSaveProblem();
            if (hadPendingConflict) {
              updateHasUnsynced(false);
              onUnsyncedChange?.(articleId, false);
            }
          }
        });
        return;
      }

      const hadLocalDiff =
        hasUnsyncedRef.current ||
        sendingRef.current !== null ||
        differsFromRemote(latestContent.current, prevRemote);
      remoteRef.current = nextRemote;
      setRemoteFrontmatterRaw(nextRemote.frontmatterRaw);

      if (hadLocalDiff) {
        reconcileRef.current(nextRemote);
        return;
      }

      keepVersionRef.current = false;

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

  const resumeWithLockRef = useRef<
    (targetId: string, isInitial: boolean, isCancelled: () => boolean) => Promise<void>
  >(async () => {});
  resumeWithLockRef.current = async (targetId, isInitial, isCancelled) => {
    // Blocked site data rejects IndexedDB. The remote body is already in hand, so
    // the article stays editable instead of waiting.
    const loadLocal = loadUnsyncedChange(targetId).catch(() => {
      if (!isCancelled()) {
        setStorageProblem("load");
      }
      return undefined;
    });

    const loadConflict = loadPendingConflict(targetId).catch(() => undefined);

    const [local, storedConflict] = await Promise.all([loadLocal, loadConflict]);
    if (isCancelled()) {
      return;
    }

    if (
      !isInitial &&
      local &&
      local.baseRevision !== remoteRef.current.revision &&
      clientRef.current
    ) {
      const fetched = await fetchRemote(
        clientRef.current,
        targetId,
        timingsRef.current.saveTimeoutMs,
      );
      if (isCancelled()) {
        return;
      }
      if (fetched) {
        remoteRef.current = fetched;
        setRemoteFrontmatterRaw(fetched.frontmatterRaw);
      }
    }

    const initialRemote = remoteRef.current;
    const asStored = resumeArticle(initialRemote, local);
    const conflictInProgress =
      storedConflict &&
      (!local
        ? true
        : storedConflict.baseRevision !== undefined
          ? local.baseRevision === storedConflict.baseRevision
          : storedConflict.remote.revision !== local.baseRevision &&
            (!differsFromRemote(storedConflict.local, asStored) ||
              storedConflict.remote.revision === initialRemote.revision))
        ? storedConflict
        : undefined;
    if (storedConflict) {
      pendingConflictRemainsRef.current.add(targetId);
    } else {
      pendingConflictRemainsRef.current.delete(targetId);
    }

    const conflictBaseRevision = local?.baseRevision ?? storedConflict?.baseRevision ?? "";
    const {
      resumed: next,
      merged,
      conflict: resumeConflict,
    } = conflictInProgress
      ? {
          resumed: {
            ...asStored,
            body: conflictInProgress.local.body,
            frontmatterRaw: conflictInProgress.local.frontmatterRaw,
            hasUnsyncedChange: true,
            baseRevision: conflictBaseRevision,
            ...(local
              ? {}
              : {
                  baseBody: undefined,
                  baseFrontmatterRaw: undefined,
                }),
          },
          merged: false,
        }
      : mergeOnResume(articleType, initialRemote, asStored, isPublishedOnMainRef.current);

    sendingRef.current = conflictInProgress ? null : (next.sending ?? null);
    sendingArticleIdRef.current = sendingRef.current ? targetId : null;
    keepVersionRef.current = conflictInProgress ? true : next.hasUnsyncedChange && !next.autosave;

    if (conflictInProgress && (!local || differsFromRemote(conflictInProgress.local, asStored))) {
      void enqueueRecordEdit(
        targetId,
        conflictInProgress.local,
        conflictInProgress.remote,
        next.baseRevision,
        knownBase(next.baseBody, next.baseFrontmatterRaw),
        undefined,
        false,
        false,
      );
    } else if (merged) {
      void enqueueRecordEdit(
        targetId,
        next,
        initialRemote,
        initialRemote.revision,
        undefined,
        undefined,
        false,
        next.autosave === true,
      );
    } else if (
      !conflictInProgress &&
      local?.sending &&
      !next.sending &&
      next.baseRevision === initialRemote.revision &&
      next.hasUnsyncedChange
    ) {
      void enqueueRecordEdit(
        targetId,
        next,
        initialRemote,
        initialRemote.revision,
        {
          body: initialRemote.body,
          frontmatterRaw: initialRemote.frontmatterRaw,
        },
        undefined,
        false,
        next.autosave === true,
      );
    }
    const hadPendingConflict = pendingConflictRemainsRef.current.has(targetId);
    const clearingPendingConflictOnResume = Boolean(
      local && !next.hasUnsyncedChange && hadPendingConflict,
    );
    if (local && !next.hasUnsyncedChange) {
      if (!hadPendingConflict) {
        onUnsyncedChange?.(targetId, false);
      }
      void enqueueClearUnsynced(targetId).then((cleared) => {
        if (
          cleared &&
          activeArticleIdRef.current === targetId &&
          !differsFromRemote(latestContent.current, remoteRef.current)
        ) {
          if (hadPendingConflict) {
            updateHasUnsynced(false);
            onUnsyncedChange?.(targetId, false);
          }
          clearSaveProblem();
        }
      });
    } else if (storedConflict && !conflictInProgress) {
      void enqueueLocalWrite(async () => {
        try {
          await clearPendingConflict(targetId);
          pendingConflictRemainsRef.current.delete(targetId);
        } catch (error) {
          setStorageProblem("save");
          throw error;
        }
      }, targetId);
    }
    latestContent.current = { body: next.body, frontmatterRaw: next.frontmatterRaw };
    baseRef.current = {
      revision: next.baseRevision,
      body: next.baseBody,
      frontmatterRaw: next.baseFrontmatterRaw,
    };
    resumedRef.current = next;
    if (isInitial) {
      setResumed(next);
    } else {
      applyRemoteBody(next.body);
    }
    setFrontmatterRaw(next.frontmatterRaw);
    setRemoteFrontmatterRaw(initialRemote.frontmatterRaw);
    updateHasUnsynced(next.hasUnsyncedChange || clearingPendingConflictOnResume);
    onResumedRef.current(next);

    editableRef.current = true;
    setOtherTabEditing(false);
    tabSyncRef.current?.postLocalEdit(targetId);

    if (conflictInProgress) {
      remoteRef.current = conflictInProgress.remote;
      if (initialRemote.revision !== conflictInProgress.remote.revision) {
        remoteSeenDuringConflictRef.current = initialRemote;
      }
      updateConflict(conflictInProgress);
      updateSyncBlock({ kind: "conflict" });
    } else if (resumeConflict) {
      enterConflict(initialRemote, resumeConflict);
    } else {
      if (next.hasUnsyncedChange) {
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
      onEditableRef.current?.();
    }
  };

  useEffect(() => {
    let cancelled = false;
    let shownServerOnly = false;
    resumedRef.current = null;
    editableRef.current = false;
    dropSending(true);
    keepVersionRef.current = false;
    inFlightRef.current = null;
    setSaving(false);
    setResumed(null);
    updateSyncBlock(null);
    updateConflict(null);
    setOtherTabEditing(false);
    otherTabIdsRef.current.clear();
    syncOtherTabOpen();
    consecutiveFailuresRef.current = 0;

    const controller = new AbortController();
    lockAbortRef.current = controller;
    acquiringLockRef.current = true;

    const showServerOnly = () => {
      if (cancelled || resumedRef.current !== null) {
        return;
      }
      shownServerOnly = true;
      const initialRemote = remoteRef.current;
      const serverOnly: ResumedArticle = {
        body: initialRemote.body,
        frontmatterRaw: initialRemote.frontmatterRaw,
        baseRevision: initialRemote.revision,
        baseBody: initialRemote.body,
        baseFrontmatterRaw: initialRemote.frontmatterRaw,
        hasUnsyncedChange: false,
        remoteChangedSinceEdit: false,
      };
      latestContent.current = { body: serverOnly.body, frontmatterRaw: serverOnly.frontmatterRaw };
      baseRef.current = {
        revision: serverOnly.baseRevision,
        body: serverOnly.baseBody,
        frontmatterRaw: serverOnly.baseFrontmatterRaw,
      };
      resumedRef.current = serverOnly;
      setResumed(serverOnly);
      setFrontmatterRaw(serverOnly.frontmatterRaw);
      setRemoteFrontmatterRaw(initialRemote.frontmatterRaw);
      updateHasUnsynced(false);
      editableRef.current = false;
      setOtherTabEditing(true);
      onResumedRef.current(serverOnly);
    };

    clearTimeout(lockWaitTimerRef.current);
    lockWaitTimerRef.current = setTimeout(showServerOnly, LOCK_WAIT_NOTICE_MS);

    void acquireArticleLock(articleId, controller.signal).then((release) => {
      clearTimeout(lockWaitTimerRef.current);
      lockWaitTimerRef.current = undefined;
      if (lockAbortRef.current === controller) {
        lockAbortRef.current = null;
      }
      acquiringLockRef.current = false;
      if (!release) {
        return;
      }
      if (cancelled || controller.signal.aborted) {
        release();
        return;
      }
      heldLocksRef.current.set(articleId, release);
      void resumeWithLockRef
        .current(articleId, !shownServerOnly && resumedRef.current === null, () => cancelled)
        .then(() => {
          if (!cancelled) {
            releaseLockIfHiddenAndCleanRef.current();
          }
        });
    });

    return () => {
      cancelled = true;
      editableRef.current = false;
      clearTimeout(lockWaitTimerRef.current);
      lockWaitTimerRef.current = undefined;
      clearLocalTimers();
      clearRemoteTimers();
      flushRef.current();
      controller.abort();
      lockAbortRef.current?.abort();
      lockAbortRef.current = null;
      acquiringLockRef.current = false;
      lockEpochRef.current += 1;
      lockHoldCountRef.current = 0;
      const held = heldLocksRef.current.get(articleId);
      const patchDone = inFlightRef.current ?? Promise.resolve();
      inFlightRef.current = null;
      if (held) {
        void Promise.allSettled([patchDone]).then(async () => {
          await localWriteRef.current;
          if (heldLocksRef.current.get(articleId) === held) {
            heldLocksRef.current.delete(articleId);
          }
          held();
        });
      }
    };
  }, [
    articleId,
    clearLocalTimers,
    clearRemoteTimers,
    syncOtherTabOpen,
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
    const prev = remoteRef.current;
    if (
      remote.revision === prev.revision &&
      remote.body === prev.body &&
      remote.frontmatterRaw === prev.frontmatterRaw
    ) {
      return;
    }
    runWhenNotComposing(() => {
      if (inFlightRef.current !== null) {
        return;
      }
      applyRemoteUpdate(remote);
    });
  }, [applyRemoteUpdate, remote, resumed, runWhenNotComposing]);

  useEffect(() => {
    const channel = createTabSync((message) => {
      if (message.articleId !== articleId) {
        return;
      }
      if (message.type === "opened") {
        otherTabIdsRef.current.add(message.tabId);
        syncOtherTabOpen();
        channel.postPresence(articleId, heldLocksRef.current.has(articleId) && editableRef.current);
        return;
      }
      if (message.type === "presence") {
        otherTabIdsRef.current.add(message.tabId);
        syncOtherTabOpen();
        return;
      }
      if (message.type === "local-edit") {
        otherTabIdsRef.current.add(message.tabId);
        syncOtherTabOpen();
        return;
      }
      if (message.type === "synced") {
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
      if (message.type === "closed") {
        otherTabIdsRef.current.delete(message.tabId);
        syncOtherTabOpen();
      }
    });
    tabSyncRef.current = channel;
    channel.postOpened(articleId);

    // Keep announcing presence so older, un-reloaded tabs stay read-only.
    const heartbeat = setInterval(() => {
      if (heldLocksRef.current.has(articleId) && editableRef.current) {
        channel.postPresence(articleId, true);
      }
    }, PRESENCE_INTERVAL_MS);

    return () => {
      clearInterval(heartbeat);
      channel.postClosed(articleId);
      channel.close();
      tabSyncRef.current = null;
    };
  }, [applyRemoteUpdate, articleId, onRemoteSynced, runWhenNotComposing, syncOtherTabOpen]);

  const retryUnavailableNow = useCallback(() => {
    if (syncBlockRef.current?.kind !== "unavailable") {
      return;
    }
    clearTimeout(backoffTimer.current);
    backoffTimer.current = undefined;
    consecutiveFailuresRef.current = 0;
    void saveToRemoteRef.current(false);
  }, []);

  const reacquireLock = useCallback(() => {
    const targetId = activeArticleIdRef.current;
    if (
      heldLocksRef.current.has(targetId) ||
      acquiringLockRef.current ||
      document.visibilityState === "hidden"
    ) {
      return;
    }
    acquiringLockRef.current = true;
    const controller = new AbortController();
    lockAbortRef.current = controller;

    clearTimeout(lockWaitTimerRef.current);
    lockWaitTimerRef.current = setTimeout(() => {
      if (!controller.signal.aborted && !heldLocksRef.current.has(targetId)) {
        setOtherTabEditing(true);
      }
    }, LOCK_WAIT_NOTICE_MS);

    void acquireArticleLock(targetId, controller.signal).then((release) => {
      clearTimeout(lockWaitTimerRef.current);
      lockWaitTimerRef.current = undefined;
      acquiringLockRef.current = false;
      if (!release) {
        if (lockAbortRef.current === controller) {
          lockAbortRef.current = null;
        }
        return;
      }
      if (controller.signal.aborted || activeArticleIdRef.current !== targetId) {
        if (lockAbortRef.current === controller) {
          lockAbortRef.current = null;
        }
        release();
        return;
      }
      heldLocksRef.current.set(targetId, release);
      void resumeWithLockRef
        .current(targetId, false, () => controller.signal.aborted)
        .then(() => {
          if (!controller.signal.aborted) {
            releaseLockIfHiddenAndCleanRef.current();
          }
        })
        .finally(() => {
          if (lockAbortRef.current === controller) {
            lockAbortRef.current = null;
          }
        });
    });
  }, []);

  useEffect(() => {
    // Mobile browsers may discard a hidden tab without further events, so flush
    // to device, send to server immediately, and release the lock when clean.
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushRef.current();
        if (editableRef.current) {
          void saveToRemoteRef.current(false);
        }
        releaseLockIfHiddenAndCleanRef.current();
      } else if (document.visibilityState === "visible") {
        if (heldLocksRef.current.has(activeArticleIdRef.current)) {
          retryUnavailableNow();
        } else {
          reacquireLock();
        }
      }
    };
    const onPageHide = () => {
      flushRef.current();
      tabSyncRef.current?.postClosed(articleId);
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("online", retryUnavailableNow);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("online", retryUnavailableNow);
    };
  }, [articleId, reacquireLock, retryUnavailableNow]);

  const current = () => ({
    content: latestContent.current,
    remote: remoteRef.current,
    hasUnsentEdits:
      differsFromRemote(latestContent.current, remoteRef.current) ||
      inFlightRef.current !== null ||
      sendingRef.current !== null,
    inConflict: conflictRef.current !== null,
    otherTabEditing: !editableRef.current,
  });

  const currentFrontmatterIssue = () =>
    formatFrontmatterIssue(
      articleType,
      latestContent.current.frontmatterRaw,
      remoteRef.current.frontmatterRaw,
      isPublishedOnMainRef.current,
    );

  const saveToDevice = async (): Promise<boolean> => {
    flushRef.current();
    const written = await localWriteRef.current;
    return written && !pendingEdit.current;
  };

  const saveToServer = async (): Promise<void> => {
    if (inFlightRef.current) {
      if (
        differsFromRemote(latestContent.current, remoteRef.current) ||
        sendingRef.current !== null
      ) {
        recordKeepVersion();
      }
      await inFlightRef.current;
      if (!lastSaveSucceededRef.current) {
        return;
      }
    }
    const wasResending = sendingRef.current !== null;
    if (differsFromRemote(latestContent.current, remoteRef.current) || wasResending) {
      await saveToRemoteRef.current(true);
      if (
        lastSaveSucceededRef.current &&
        wasResending &&
        differsFromRemote(latestContent.current, remoteRef.current)
      ) {
        await saveToRemoteRef.current(true);
      }
    }
  };

  const edit = (change: Partial<ArticleContent>): ArticleContent | null => {
    if (change.frontmatterRaw !== undefined) {
      setFrontmatterRaw(change.frontmatterRaw);
    }
    if (applyingRemoteRef.current || !resumed) {
      return null;
    }

    if (!editableRef.current) {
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
      autosave: !keepVersionRef.current,
    };

    setLocalSavePending(true);
    clearTimeout(localSaveTimer.current);
    localSaveTimer.current = setTimeout(
      () => flushRef.current(),
      timingsRef.current.localSaveDelayMs,
    );
    const unsynced = differsFromRemote(content, currentRemote) || sendingRef.current !== null;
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
      const issue = formatFrontmatterIssue(
        articleType,
        content.frontmatterRaw,
        currentRemote.frontmatterRaw,
        isPublishedOnMainRef.current,
      );
      if (issue && sendingRef.current === null) {
        clearRemoteTimers();
        updateSyncBlock({ kind: "invalid-frontmatter", parts: { message: issue } });
      } else {
        if (!issue && syncBlockRef.current?.kind === "invalid-frontmatter") {
          updateSyncBlock(null);
        }
        scheduleRemoteSave();
      }
    } else {
      clearRemoteTimers();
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
    const currentConflict = conflictRef.current;
    if (!currentConflict || !editableRef.current) {
      return;
    }

    const next = chooseHunk(currentConflict, field, hunkIndex, choice);
    updateConflict(next);
    setConflictError(null);

    flushRef.current();
    void enqueueSavePendingConflict(articleId, next);
  };

  const resolveCurrentConflict = (): ArticleContent | null => {
    const pending = conflictRef.current;
    const resolved = pending ? resolveConflict(pending) : null;
    if (!pending || !resolved || !editableRef.current) {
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
    updateConflict(null);
    updateSyncBlock(null);
    keepVersionRef.current = true;
    let resolvedWritten = false;
    const unsynced = adoptContentOnRemote(resolved, pending.remote, (ok) => {
      resolvedWritten = ok;
    });
    pendingConflictRemainsRef.current.add(articleId);
    void enqueueLocalWrite(async () => {
      if (!resolvedWritten) {
        return;
      }
      try {
        await clearPendingConflict(articleId);
        pendingConflictRemainsRef.current.delete(articleId);
      } catch (error) {
        setStorageProblem("save");
        throw error;
      }
      if (pendingEdit.current === null) {
        clearSaveProblem();
      }
    }, articleId);

    if (newerRemote && newerRemote.revision !== pending.remote.revision) {
      keepVersionRef.current = true;
      reconcileRef.current(newerRemote);
    } else if (unsynced) {
      void saveToRemoteRef.current(true);
    }

    return resolved;
  };

  const discardLocalEdits = async (): Promise<boolean> => {
    const wasMissing = remoteMissingRef.current || syncBlockRef.current?.kind === "missing";
    pendingEdit.current = null;
    dropSending(false);
    clearLocalTimers();
    clearRemoteTimers();
    if (conflictRef.current !== null) {
      pendingConflictRemainsRef.current.add(articleId);
    }
    const cleared = await enqueueClearUnsynced(articleId);
    if (activeArticleIdRef.current !== articleId) {
      return cleared;
    }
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
        autosave: !keepVersionRef.current,
      };
      setStorageProblem("save");
      setLocalSavePending(true);
      return false;
    }
    keepVersionRef.current = false;
    updateConflict(null);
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
    onUnsyncedChange?.(articleId, false);
    return true;
  };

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
      let recorded = false;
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
          recorded = await enqueueRecordEdit(
            created.id,
            { body: contentToRecord.body, frontmatterRaw: nextFrontmatter },
            {
              body: created.body,
              frontmatterRaw: created.frontmatterRaw,
              revision: created.revision,
            },
            created.revision,
            undefined,
            undefined,
            created.id !== articleId,
            false,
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

      const movedContent = !editsLeftUnsynced || recorded;
      const hadConflict =
        conflictRef.current !== null || pendingConflictRemainsRef.current.has(articleId);
      if (movedContent) {
        updateConflict(null);
        if (hadConflict) {
          pendingConflictRemainsRef.current.add(articleId);
        }
      }
      pendingEdit.current = null;
      dropSending(true);
      if (activeArticleIdRef.current === articleId) {
        keepVersionRef.current = editsLeftUnsynced;
      }
      clearLocalTimers();
      clearRemoteTimers();
      let cleared = false;
      if (movedContent && (!editsLeftUnsynced || created.id !== articleId)) {
        cleared = await enqueueClearUnsynced(articleId);
      } else if (movedContent && hadConflict) {
        await enqueueLocalWrite(async () => {
          try {
            await clearPendingConflict(articleId);
            pendingConflictRemainsRef.current.delete(articleId);
          } catch (error) {
            setStorageProblem("save");
            throw error;
          }
        }, articleId);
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
    dropSending(true);
    keepVersionRef.current = false;
    clearLocalTimers();
    clearRemoteTimers();
    updateConflict(null);
    pendingConflictRemainsRef.current.add(articleId);
    return enqueueClearUnsynced(articleId);
  };

  const markLocalCopyDropped = () => {
    updateHasUnsynced(false);
    onUnsyncedChange?.(articleId, false);
  };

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
    const cleared = await dropLocalCopy();
    if (cleared) {
      clearSaveProblem();
    }
    markLocalCopyDropped();
  };

  const mergeLatestRemote = async (): Promise<void> => {
    const latest =
      clientRef.current &&
      (await fetchRemote(clientRef.current, articleId, timingsRef.current.saveTimeoutMs));
    if (latest) {
      runWhenNotComposing(() => reconcileRef.current(latest));
    }
  };

  const showLatestRemote = async (): Promise<boolean> => {
    const latest =
      clientRef.current &&
      (await fetchRemote(clientRef.current, articleId, timingsRef.current.saveTimeoutMs));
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
    if (differsFromRemote(latestContent.current, doc)) {
      keepVersionRef.current = true;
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
    keepLock,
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
