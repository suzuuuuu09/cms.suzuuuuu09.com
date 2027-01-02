import { AtomicCodeMirrorEditor, type AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import "@atomic-editor/editor/styles.css";
import type { CmsRpcClient } from "@cms/api-contract/client";
import { formatBody } from "@cms/api-contract/formatting";
import {
  type ArticleDocument,
  type ArticleStatus,
  type ArticleSummary,
  type ArticleType,
  type ArticleVersion,
  type CmsSettings,
  type DeleteArticleResult,
  type DeployStatusResult,
  type FrontmatterIssueInput,
  type PublishResult,
  type UnpublishResult,
  checkDraftFrontmatter,
  DEFAULT_CMS_SETTINGS,
  editFrontmatterField,
  readFrontmatter,
  slugSchema,
  textlintConfigOverride,
} from "@cms/api-contract/schemas";
import { isolateHistory } from "@codemirror/commands";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ArrowUp, MoreHorizontal, X } from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { AssetPanel } from "@/components/asset-panel";
import { BacklinksPanel } from "@/components/backlinks-panel";
import { ConflictResolutionView } from "@/components/conflict-resolution-view";
import { ArticleTitleField } from "@/components/article-title-field";
import { FrontmatterPanel } from "@/components/frontmatter-panel";
import { DeleteArticleDialog, type DeleteArticleOutcome } from "@/components/delete-article-dialog";
import { DuplicateArticleDialog } from "@/components/duplicate-article-dialog";
import {
  PublishArticleDialog,
  type PublishOptions,
  type PublishOutcome,
  type PublishPreparation,
} from "@/components/publish-article-dialog";
import {
  UnpublishArticleDialog,
  type UnpublishOutcome,
} from "@/components/unpublish-article-dialog";
import type { BacklinkPreparation } from "@/components/backlink-impact-list";
import { fileText, HistoryView } from "@/components/history-view";
import {
  ImageUploadButton,
  MarkdownToolbar,
  VIDEO_FILE_ACCEPT,
} from "@/components/markdown-toolbar";
import { ImageUploadStatus, type ImageUploadJobView } from "@/components/image-upload-status";
import { MissingArticleBanner } from "@/components/missing-article-banner";
import { isCoarsePointer, OutlinePanel, useOutline } from "@/components/outline-panel";
import { ResponsivePane, usePane } from "@/components/responsive-pane";
import {
  DocumentCountLong,
  DocumentCountShort,
  useDocumentCount,
} from "@/components/text-count-status";
import { Button } from "@/components/ui/button";
import { SlidingTabBar } from "@/components/ui/sliding-tab-bar";
import { ApiErrorText } from "@/components/api-error-text";
import {
  NETWORK_ERROR_MESSAGE,
  describeThrownError,
  formatApiErrorDisplay,
  type ApiErrorDisplayParts,
} from "@/lib/api-error-display";
import { describeCreateError, SLUG_FORMAT_MESSAGE } from "@/lib/article-creation";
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
import { articleReferenceCompletion } from "@/lib/article-reference-completion";
import { hardBreakMarks } from "@/lib/hard-break-marks";
import { AssetUploader, AssetUploadError } from "@/lib/asset-upload-client";
import {
  convertImageFile,
  ImageConversionError,
  isDeterministicConversionError,
} from "@/lib/image-conversion";
import {
  convertVideoFile,
  isDeterministicVideoConversionError,
  isVideoFile,
  type VideoConversionEnv,
  VideoConversionError,
} from "@/lib/video-conversion";
import {
  hardBreakKeymap,
  imageInsertTrackerExtension,
  imagePasteDropExtension,
  type ImageInsertTracker,
  insertImageReference,
} from "@/lib/markdown-commands";
import { linkTitlePasteExtension } from "@/lib/link-title";
import {
  textlintExtension,
  textlintSettingsChanged,
  type TextlintWorkerLike,
} from "@/lib/textlint";
import { wikiImageBlocks } from "@/lib/editor-image-blocks";
import { useRemoteEditorSync } from "@/lib/remote-editor-sync";
import { requestRestore } from "@/lib/restore-version";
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
export { BACKOFF_INITIAL_MS, BACKOFF_MAX_MS };

const STORAGE_SAVE_LEAVE_MESSAGE =
  "端末に保存できていない編集があります。移動すると、端末に書けていない入力は失われます。移動しますか？";

let storageLeaveConfirmed = false;
let storageLeaveUnloading = false;
let storageLeaveRollbackTimer: ReturnType<typeof setTimeout> | undefined;

function armStorageLeaveConfirmation(): void {
  storageLeaveConfirmed = true;
  clearTimeout(storageLeaveRollbackTimer);
  storageLeaveRollbackTimer = setTimeout(() => {
    if (!storageLeaveUnloading) {
      storageLeaveConfirmed = false;
    }
  }, 0);
}

export function markStorageLeaveConfirmed(): void {
  armStorageLeaveConfirmation();
}

export function confirmLeaveWhenStorageSaveFailed(hasStorageSaveProblem: boolean): boolean {
  if (!hasStorageSaveProblem || storageLeaveConfirmed) {
    return true;
  }
  const leave = window.confirm(STORAGE_SAVE_LEAVE_MESSAGE);
  if (leave) {
    armStorageLeaveConfirmation();
  }
  return leave;
}

export function shouldAskBeforeStorageLeave(
  event: {
    button: number;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
  },
  anchor: HTMLAnchorElement,
): boolean {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
    return false;
  }
  if (anchor.target && anchor.target !== "_self") {
    return false;
  }
  if (anchor.hasAttribute("download")) {
    return false;
  }
  const hrefAttribute = anchor.getAttribute("href") ?? "";
  if (hrefAttribute.startsWith("#")) {
    return false;
  }
  try {
    const href = new URL(anchor.href);
    if (
      href.hash &&
      href.pathname === window.location.pathname &&
      href.search === window.location.search
    ) {
      return false;
    }
  } catch {}
  return true;
}

function formatSaveClock(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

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

interface InternalImageJob {
  tracker: ImageInsertTracker;
  file: File;
  kind: "image" | "video";
  blob: Blob | null;
  sha256: string | null;
  idempotencyKey: string | null;
  abort: (() => void) | null;
  cancelConversion: (() => void) | null;
  cancelled: boolean;
  queued: boolean;
  active: boolean;
}

const SIDE_TABS = [
  { tab: "frontmatter", label: "Frontmatter" },
  { tab: "outline", label: "アウトライン" },
  { tab: "backlinks", label: "バックリンク" },
] as const;
const CLIENT_SIDE_TABS = [
  { tab: "assets", label: "画像" },
  { tab: "history", label: "変更履歴" },
] as const;
type SideTab = (typeof SIDE_TABS | typeof CLIENT_SIDE_TABS)[number]["tab"];

const MENU_ITEM_CLASS =
  "[&>button]:w-full [&>button]:justify-start [&>button]:border-transparent [&>button]:bg-transparent [&>button]:font-normal [&>button]:hover:bg-accent";

interface ArticleEditorProps {
  articleId: string;
  articleType: ArticleType;
  remote: RemoteArticle;
  articles?: ArticleSummary[];
  backlinks?: { articles: ArticleSummary[] | null; failed: boolean };
  onUnsyncedChange?: (articleId: string, hasUnsyncedChange: boolean) => void;
  onStorageSaveProblemChange?: (hasStorageSaveProblem: boolean) => void;
  editorHandleRef?: RefObject<AtomicCodeMirrorEditorHandle | null>;
  client?: CmsRpcClient;
  imageSettings?: CmsSettings["image"];
  textlintRules?: CmsSettings["textlint"]["rules"];
  textlintAllow?: CmsSettings["textlint"]["allow"];
  textlintCreateWorker?: () => TextlintWorkerLike;
  videoSettings?: CmsSettings["video"];
  videoConversionEnv?: VideoConversionEnv;
  syncTimings?: Partial<SyncTimings>;
  remoteMissing?: boolean;
  hasDraft?: boolean;
  articleStatus?: ArticleStatus;
  onMain?: boolean;
  isPublishedOnMain?: boolean;
  syncPausedReason?: "auth" | "fatal" | null;
  onRemoteSynced?: (doc: ArticleDocument) => void;
  onArticleRecreated?: (doc: ArticleDocument) => void;
  onArticleDuplicated?: (doc: ArticleDocument) => void;
  onDraftDiscarded?: (article: ArticleDocument | null) => void;
  onArticlePublished?: (result: PublishResult) => void;
  onArticleUnpublished?: (result: UnpublishResult) => void;
  onArticleDeleted?: (result: DeleteArticleResult) => void;
  onAuthExpired?: () => void;
  onFatalSyncError?: (
    code: "UPSTREAM_MISCONFIGURED" | "INCOMPATIBLE_API_VERSION",
    parts: ApiErrorDisplayParts,
  ) => void;
  onRefreshBacklinks?: () => void;
  onOpenList?: () => void;
  onEditorReadyChange?: (ready: boolean) => void;
  onRevealEditor?: () => void;
  statusSlot: HTMLElement | null;
  menuSlot: HTMLElement | null;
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

function frontmatterIssuesFromDetails(
  details: Record<string, unknown> | undefined,
): FrontmatterIssueInput[] | undefined {
  const raw = details?.issues;
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const issues = raw.filter(
    (issue): issue is FrontmatterIssueInput =>
      typeof issue === "object" &&
      issue !== null &&
      typeof (issue as { message?: unknown }).message === "string" &&
      ((issue as { field?: unknown }).field === null ||
        typeof (issue as { field?: unknown }).field === "string"),
  );
  return issues.length > 0 ? issues : undefined;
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

export function ArticleEditor({
  articleId,
  articleType,
  remote,
  articles = [],
  backlinks = { articles: null, failed: false },
  onUnsyncedChange,
  onStorageSaveProblemChange,
  editorHandleRef,
  client,
  imageSettings,
  textlintRules,
  textlintAllow,
  textlintCreateWorker,
  videoSettings,
  videoConversionEnv,
  syncTimings,
  remoteMissing = false,
  hasDraft = false,
  articleStatus = "draft",
  onMain,
  isPublishedOnMain = false,
  syncPausedReason = null,
  onRemoteSynced,
  onArticleRecreated,
  onArticleDuplicated,
  onDraftDiscarded,
  onArticlePublished,
  onArticleUnpublished,
  onArticleDeleted,
  onAuthExpired,
  onFatalSyncError,
  onRefreshBacklinks,
  onOpenList,
  onEditorReadyChange,
  onRevealEditor,
  statusSlot,
  menuSlot,
}: ArticleEditorProps) {
  const timings = useMemo<SyncTimings>(
    () => ({ ...DEFAULT_SYNC_TIMINGS, ...syncTimings }),
    [syncTimings],
  );
  const timingsRef = useRef(timings);
  timingsRef.current = timings;

  const clientRef = useRef(client);
  clientRef.current = client;
  const imageSettingsRef = useRef(imageSettings);
  imageSettingsRef.current = imageSettings;
  const textlintRulesRef = useRef(textlintRules);
  textlintRulesRef.current = textlintRules;
  const textlintAllowRef = useRef(textlintAllow);
  textlintAllowRef.current = textlintAllow;
  const textlintCreateWorkerRef = useRef(textlintCreateWorker);
  textlintCreateWorkerRef.current = textlintCreateWorker;
  const videoSettingsRef = useRef(videoSettings);
  videoSettingsRef.current = videoSettings;
  const videoConversionEnvRef = useRef(videoConversionEnv);
  videoConversionEnvRef.current = videoConversionEnv;
  const remoteMissingRef = useRef(remoteMissing);
  remoteMissingRef.current = remoteMissing;
  const isPublishedOnMainRef = useRef(isPublishedOnMain);
  isPublishedOnMainRef.current = isPublishedOnMain;
  const syncPausedReasonRef = useRef(syncPausedReason);
  syncPausedReasonRef.current = syncPausedReason;

  const [resumed, setResumed] = useState<ResumedArticle | null>(null);
  const [frontmatterRaw, setFrontmatterRaw] = useState("");
  const [remoteFrontmatterRaw, setRemoteFrontmatterRaw] = useState(remote.frontmatterRaw);
  const sidePane = usePane("cms.pane.frontmatter", { defaultOpen: false });

  // The sheet is a <dialog> in this subtree, which the page hides under the
  // preview (ADR-074) while the header portals stay live (ADR-090). Calling
  // showModal on it from a hidden subtree leaves an invisible modal that
  // inerts the page, so opening first asks the page to reveal the editor and
  // the open itself lands in the effect of a render after that — never in the
  // same handler that still runs against the hidden wrapper (#108).
  const pendingSidePaneOpenerRef = useRef<HTMLElement | null>(null);
  const [sidePaneOpenPending, setSidePaneOpenPending] = useState(false);
  const openSidePane = useCallback(
    (opener?: HTMLElement | null) => {
      onRevealEditor?.();
      pendingSidePaneOpenerRef.current = opener ?? null;
      setSidePaneOpenPending(true);
    },
    [onRevealEditor],
  );
  useEffect(() => {
    if (!sidePaneOpenPending) {
      return;
    }
    setSidePaneOpenPending(false);
    sidePane.setOpen(true, pendingSidePaneOpenerRef.current);
  }, [sidePaneOpenPending, sidePane]);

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
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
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

  const matchedSync =
    !saving && !hasUnsyncedChange && !remoteMissing && syncBlock?.kind !== "missing";
  const prevMatchedRef = useRef(matchedSync);
  const [syncPulseKey, setSyncPulseKey] = useState(0);
  useEffect(() => {
    const wasMatched = prevMatchedRef.current;
    prevMatchedRef.current = matchedSync;
    if (matchedSync && !wasMatched) {
      setSyncPulseKey((key) => key + 1);
    }
  }, [matchedSync]);

  const publishPreparedRevisionRef = useRef<string | null>(null);
  const backlinkPreparedRevisionRef = useRef<string | null>(null);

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

  const [recreateSlug, setRecreateSlug] = useState(() =>
    defaultSlugOf(articleId, remote.frontmatterRaw),
  );
  const [recreateError, setRecreateError] = useState<string | null>(null);
  const [recreating, setRecreating] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [discarded, setDiscarded] = useState(false);
  const [discardError, setDiscardError] = useState<string | null>(null);

  const { count, extension: countExtension } = useDocumentCount(resumed?.body ?? "");
  const ownEditorHandleRef = useRef<AtomicCodeMirrorEditorHandle | null>(null);
  const handleRef = editorHandleRef ?? ownEditorHandleRef;

  const editorReady = resumed !== null && statusSlot !== null && menuSlot !== null;
  useEffect(() => {
    onEditorReadyChange?.(editorReady);
    return () => onEditorReadyChange?.(false);
  }, [editorReady, onEditorReadyChange]);

  const articleIdRef = useRef(articleId);
  articleIdRef.current = articleId;
  const [imageJobs, setImageJobs] = useState<ImageUploadJobView[]>([]);
  const imageJobInternalsRef = useRef(new Map<string, InternalImageJob>());
  const imageTrackersRef = useRef<ImageInsertTracker[]>([]);
  const imageQueueRef = useRef<string[]>([]);
  const imageProcessingRef = useRef(false);
  const imageUnmountedRef = useRef(false);
  const enqueueImageFilesRef = useRef<(files: File[], pos?: number) => void>(() => {});
  const sendImageJobRef = useRef<(jobId: string) => Promise<void>>(async () => {});
  const processImageQueueRef = useRef<() => Promise<void>>(async () => {});
  const outline = useOutline();
  const [sideTab, setSideTab] = useState<SideTab>("frontmatter");
  const [assetRefreshToken, setAssetRefreshToken] = useState(0);
  const [historyText, setHistoryText] = useState("");
  const [historyKey, setHistoryKey] = useState(0);
  const [restoring, setRestoring] = useState(false);
  const [dangerousOpen, setDangerousOpen] = useState(false);
  const dangerousMenuRef = useRef<HTMLDetailsElement>(null);
  const dangerousSummaryRef = useRef<HTMLElement>(null);
  const [pendingFrontmatterFocus, setPendingFrontmatterFocus] = useState<string | null>(null);
  const focusEditor = useCallback(() => {
    try {
      handleRef.current?.focus();
    } catch {}
  }, [handleRef]);

  const wasSidePaneRef = useRef({ open: sidePane.open, isOverlay: sidePane.isOverlay });
  // An outline jump on a touch device closes the sheet without focusing the
  // editor (that would raise the keyboard over the heading, ux-editor.md).
  const suppressSheetFocusRef = useRef(false);

  useEffect(() => {
    const was = wasSidePaneRef.current;
    wasSidePaneRef.current = { open: sidePane.open, isOverlay: sidePane.isOverlay };
    if (!was.open || sidePane.open || !was.isOverlay || !sidePane.isOverlay) {
      return;
    }
    if (suppressSheetFocusRef.current) {
      suppressSheetFocusRef.current = false;
      return;
    }
    if (conflict !== null) {
      return;
    }
    focusEditor();
  }, [sidePane.open, sidePane.isOverlay, conflict, focusEditor]);

  useEffect(() => {
    if (!dangerousOpen) {
      return;
    }
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      const menu = dangerousMenuRef.current;
      if (menu && event.target instanceof Node && !menu.contains(event.target)) {
        setDangerousOpen(false);
      }
    };
    document.addEventListener("pointerdown", closeOnOutsidePointerDown, true);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointerDown, true);
  }, [dangerousOpen]);

  useEffect(() => {
    const closeMenuOnDialogClose = (event: Event) => {
      const menu = dangerousMenuRef.current;
      if (menu && event.target instanceof HTMLDialogElement && menu.contains(event.target)) {
        setDangerousOpen(false);
        queueMicrotask(() => dangerousSummaryRef.current?.focus());
      }
    };
    document.addEventListener("close", closeMenuOnDialogClose, true);
    return () => document.removeEventListener("close", closeMenuOnDialogClose, true);
  }, []);

  useEffect(() => {
    if (!pendingFrontmatterFocus || !sidePane.open || sideTab !== "frontmatter") {
      return;
    }
    const targetId =
      pendingFrontmatterFocus === "__yaml"
        ? "frontmatter-yaml"
        : `frontmatter-${pendingFrontmatterFocus}`;
    const target = document.getElementById(targetId) ?? document.getElementById("frontmatter-yaml");
    setPendingFrontmatterFocus(null);
    if (target instanceof HTMLElement) {
      target.focus();
    }
  }, [pendingFrontmatterFocus, sidePane.open, sideTab]);

  const conflictRegionRef = useRef<HTMLDivElement>(null);
  const wasConflictRef = useRef(false);
  // The conflict view replaces the (hidden) editor, so it takes focus when
  // it appears and hands it back to the editor once it is resolved.
  useEffect(() => {
    const hadConflict = wasConflictRef.current;
    wasConflictRef.current = conflict !== null;
    if (conflict !== null && !hadConflict) {
      conflictRegionRef.current?.focus({ preventScroll: true });
    } else if (conflict === null && hadConflict) {
      focusEditor();
    }
  }, [conflict, focusEditor]);

  const restoredRef = useRef(false);
  // The focus waits for the render that lifts the editor's inert.
  useEffect(() => {
    if (!restoring && restoredRef.current) {
      restoredRef.current = false;
      focusEditor();
    }
  }, [restoring, focusEditor]);
  const { remoteSyncExtension, applyRemoteBody, applyingRemoteRef, runWhenNotComposing } =
    useRemoteEditorSync();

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

  const imageInsertExtension = useMemo(
    () => imageInsertTrackerExtension(() => imageTrackersRef.current),
    [],
  );
  const imagePasteDropExt = useMemo(
    () =>
      imagePasteDropExtension((files, pos) => {
        enqueueImageFilesRef.current(files, pos);
      }),
    [],
  );

  const hasClient = client !== undefined && client !== null;
  const linkTitleExtension = useMemo(
    () =>
      hasClient
        ? linkTitlePasteExtension(async (url) => {
            const activeClient = clientRef.current;
            if (!activeClient) {
              return null;
            }
            try {
              const res = await activeClient.api["link-title"].$get({ query: { url } });
              if (!res.ok) {
                return null;
              }
              return (await res.json()).data.title ?? null;
            } catch {
              return null;
            }
          })
        : null,
    [hasClient],
  );

  const textlintLintExtension = useMemo(
    () =>
      hasClient
        ? textlintExtension({
            createWorker: () =>
              textlintCreateWorkerRef.current?.() ??
              (new Worker("/textlint/textlint-worker.js") as unknown as TextlintWorkerLike),
            getRules: () => textlintRulesRef.current,
            getAllow: () => textlintAllowRef.current,
          })
        : null,
    [hasClient],
  );

  const wikiImageExtension = useMemo(() => wikiImageBlocks(), []);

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

  const editorExtensions = useMemo(
    () => [
      otherTabEditBlockExtension,
      countExtension,
      outline.extension,
      remoteSyncExtension,
      hardBreakKeymap,
      hardBreakMarks,
      referenceCompletion,
      imageInsertExtension,
      imagePasteDropExt,
      ...(linkTitleExtension ? [linkTitleExtension] : []),
      ...(textlintLintExtension ? [textlintLintExtension] : []),
      wikiImageExtension,
    ],
    [
      otherTabEditBlockExtension,
      countExtension,
      outline.extension,
      remoteSyncExtension,
      referenceCompletion,
      imageInsertExtension,
      imagePasteDropExt,
      linkTitleExtension,
      textlintLintExtension,
      wikiImageExtension,
    ],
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
  const saveShortcutRef = useRef<() => void>(() => {});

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

  const openFrontmatterForIssue = (field?: string | null, opener?: HTMLElement | null) => {
    setSideTab("frontmatter");
    openSidePane(opener);
    setPendingFrontmatterFocus(field ?? "__yaml");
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
        openFrontmatterForIssue(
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
            openFrontmatterForIssue(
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
      setRecreateSlug(defaultSlugOf(articleId, next.frontmatterRaw));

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
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        saveShortcutRef.current();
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

  const leaveNeedsConfirmation =
    storageProblem === "save" || (otherTabEditing && localSavePending && hasUnsyncedChange);

  useEffect(() => {
    onStorageSaveProblemChange?.(leaveNeedsConfirmation);
    return () => onStorageSaveProblemChange?.(false);
  }, [onStorageSaveProblemChange, leaveNeedsConfirmation]);

  useEffect(() => {
    if (!leaveNeedsConfirmation) {
      storageLeaveConfirmed = false;
      storageLeaveUnloading = false;
      return;
    }
    const warnOnLeave = (event: BeforeUnloadEvent) => {
      if (storageLeaveConfirmed) {
        storageLeaveConfirmed = false;
        return;
      }
      event.preventDefault();
      event.returnValue = "";
    };
    const noteUnloading = () => {
      storageLeaveUnloading = true;
    };
    window.addEventListener("beforeunload", warnOnLeave);
    window.addEventListener("pagehide", noteUnloading);
    return () => {
      window.removeEventListener("beforeunload", warnOnLeave);
      window.removeEventListener("pagehide", noteUnloading);
    };
  }, [leaveNeedsConfirmation]);

  // ADR-086 Context (re-login): reloading is the way back through Access, but only
  // once unsynced edits are on this device. Anything still pending is flushed
  // first; if that cannot land either, Decision 3's confirmation goes first.
  const handleRelogin = useCallback(async () => {
    flushRef.current();
    const written = await localWriteRef.current;
    const yieldedInputUnsaved =
      otherTabEditingRef.current &&
      localSavePendingRef.current &&
      differsFromRemote(latestContent.current, remoteRef.current);
    const savedLocally = !yieldedInputUnsaved && written && !pendingEdit.current;
    if (!savedLocally) {
      if (
        !window.confirm(
          "端末に保存できていない編集があります。再ログインすると、端末に書けていない入力は失われます。再ログインしますか？",
        )
      ) {
        return;
      }
    }
    markStorageLeaveConfirmed();
    window.location.reload();
  }, []);

  const handleCopyArticleText = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(fileText(latestContent.current));
      setCopyNotice("コピーしました。");
    } catch {
      setCopyNotice("コピーできませんでした。");
    }
  }, []);

  const showInHistory = (content: ArticleContent) => {
    if (sideTab === "history") {
      setHistoryText(fileText(content));
    }
  };

  const handleContentChange = (change: Partial<ArticleContent>) => {
    if (applyingRemoteRef.current || !resumed) {
      return;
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
      return;
    }

    const content = { ...latestContent.current, ...change };
    latestContent.current = content;
    showInHistory(content);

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
  };

  const getEditorView = useCallback(() => {
    const dom = handleRef.current?.getContentDOM();
    return dom ? EditorView.findFromDOM(dom) : null;
  }, [handleRef]);

  const textlintOverride = JSON.stringify(
    textlintConfigOverride({ rules: textlintRules ?? {}, allow: textlintAllow }),
  );
  useEffect(() => {
    getEditorView()?.dispatch({ effects: textlintSettingsChanged.of(null) });
  }, [getEditorView, textlintOverride]);

  const updateImageJob = (jobId: string, patch: Partial<ImageUploadJobView>) => {
    setImageJobs((previous) =>
      previous.map((job) => (job.id === jobId ? { ...job, ...patch } : job)),
    );
  };

  sendImageJobRef.current = async (jobId: string) => {
    const internal = imageJobInternalsRef.current.get(jobId);
    if (!internal?.blob || imageUnmountedRef.current) {
      return;
    }
    const baseUrl = typeof window !== "undefined" ? window.location.origin : "";
    const prepared = new AssetUploader({ baseUrl }).prepare(internal.blob, articleIdRef.current, {
      idempotencyKey: internal.idempotencyKey ?? undefined,
      ...(internal.kind === "video"
        ? {
            contentType: "video/mp4",
            media: "video" as const,
            contentSha256: internal.sha256 ?? undefined,
          }
        : {}),
    });
    internal.idempotencyKey = prepared.idempotencyKey;
    updateImageJob(jobId, {
      phase: "uploading",
      progressPercent: 0,
      message: null,
      canRetry: true,
    });

    const { promise, abort } = prepared.send({
      onProgress: (progress) => updateImageJob(jobId, { progressPercent: progress.percent }),
    });
    internal.abort = abort;

    try {
      const { key } = await promise;
      internal.abort = null;
      if (imageUnmountedRef.current) {
        return;
      }
      setAssetRefreshToken((previous) => previous + 1);
      const view = getEditorView();
      let message: string | null = null;
      let inserted = false;
      if (!view || internal.tracker.pos === null) {
        message =
          internal.kind === "video"
            ? "エディターが開いていないため、動画の参照を挿入できませんでした。"
            : "エディターが開いていないため、画像の参照を挿入できませんでした。";
      } else if (insertImageReference(view, internal.tracker.pos, key)) {
        inserted = true;
      } else {
        message =
          internal.kind === "video"
            ? "コードブロックの中のため、動画の参照を挿入できませんでした。"
            : "コードブロックの中のため、画像の参照を挿入できませんでした。";
      }
      internal.tracker.pos = null;
      imageTrackersRef.current = imageTrackersRef.current.filter(
        (tracker) => tracker !== internal.tracker,
      );
      updateImageJob(jobId, {
        phase: "done",
        progressPercent: null,
        message,
        assetKey: key,
        inserted,
        kind: internal.kind,
      });
    } catch (error) {
      internal.abort = null;
      if (imageUnmountedRef.current) {
        return;
      }
      if (error instanceof AssetUploadError && error.kind === "aborted") {
        updateImageJob(jobId, {
          phase: "cancelled",
          progressPercent: null,
          message: "キャンセルしました。",
          canRetry: true,
        });
      } else {
        updateImageJob(jobId, {
          phase: "failed",
          progressPercent: null,
          message: describeThrownError(error),
          canRetry: !(error instanceof AssetUploadError) || error.canRetry,
        });
      }
    }
  };

  processImageQueueRef.current = async () => {
    if (imageProcessingRef.current) {
      return;
    }
    imageProcessingRef.current = true;
    try {
      while (imageQueueRef.current.length > 0) {
        // Unmounting (switching articles remounts the editor) empties the
        // queue and stops the loop here, so nothing converts or uploads
        // under the previous article's id.
        if (imageUnmountedRef.current) {
          return;
        }
        const jobId = imageQueueRef.current.shift() as string;
        const internal = imageJobInternalsRef.current.get(jobId);
        if (!internal) {
          continue;
        }
        internal.queued = false;

        if (internal.cancelled) {
          updateImageJob(jobId, {
            phase: "cancelled",
            progressPercent: null,
            message: "キャンセルしました。",
            canRetry: true,
          });
          continue;
        }

        internal.active = true;
        try {
          if (!internal.blob) {
            updateImageJob(jobId, {
              phase: "converting",
              progressPercent: null,
              message: null,
            });
            try {
              if (internal.kind === "video") {
                const convertedVideo = await convertVideoFile(
                  internal.file,
                  videoConversionEnvRef.current,
                  videoSettingsRef.current ?? DEFAULT_CMS_SETTINGS.video,
                  {
                    onProgress: (percent) => updateImageJob(jobId, { progressPercent: percent }),
                    registerCancel: (cancel) => {
                      internal.cancelConversion = cancel;
                      if (internal.cancelled) {
                        cancel();
                      }
                    },
                  },
                );
                internal.blob = convertedVideo.blob;
                internal.sha256 = convertedVideo.sha256;
              } else {
                const converted = await convertImageFile(
                  internal.file,
                  undefined,
                  imageSettingsRef.current ?? DEFAULT_CMS_SETTINGS.image,
                );
                internal.blob = converted.blob;
              }
            } catch (error) {
              internal.cancelConversion = null;
              if (imageUnmountedRef.current) {
                return;
              }
              if (internal.cancelled) {
                updateImageJob(jobId, {
                  phase: "cancelled",
                  message: "キャンセルしました。",
                  canRetry: true,
                });
                continue;
              }
              // The tracker stays mapped so a retry still inserts where the
              // file was originally pasted or dropped. A failure the same
              // file would repeat identically gets no retry (ADR-070).
              updateImageJob(jobId, {
                phase: "failed",
                progressPercent: null,
                message:
                  error instanceof ImageConversionError || error instanceof VideoConversionError
                    ? error.message
                    : internal.kind === "video"
                      ? "動画を変換できませんでした。"
                      : "画像を変換できませんでした。",
                canRetry:
                  !isDeterministicConversionError(error) &&
                  !isDeterministicVideoConversionError(error),
              });
              continue;
            }
            internal.cancelConversion = null;
            if (imageUnmountedRef.current) {
              return;
            }
            if (internal.cancelled) {
              updateImageJob(jobId, {
                phase: "cancelled",
                message: "キャンセルしました。",
                canRetry: true,
              });
              continue;
            }
          }
          if (imageUnmountedRef.current) {
            return;
          }
          await sendImageJobRef.current(jobId);
        } finally {
          internal.active = false;
          internal.abort = null;
          internal.cancelConversion = null;
        }
      }
    } finally {
      imageProcessingRef.current = false;
    }
  };

  enqueueImageFilesRef.current = (files: File[], pos?: number) => {
    if (files.length === 0 || imageUnmountedRef.current || otherTabEditingRef.current) {
      return;
    }
    const view = getEditorView();
    const startPos = pos ?? view?.state.selection.main.head ?? latestContent.current.body.length;
    const newJobs: ImageUploadJobView[] = [];
    for (const file of files) {
      const jobId = crypto.randomUUID();
      const tracker: ImageInsertTracker = { pos: startPos };
      imageTrackersRef.current.push(tracker);
      const kind = isVideoFile(file) ? "video" : "image";
      imageJobInternalsRef.current.set(jobId, {
        tracker,
        file,
        kind,
        blob: null,
        sha256: null,
        idempotencyKey: null,
        abort: null,
        cancelConversion: null,
        cancelled: false,
        queued: true,
        active: false,
      });
      imageQueueRef.current.push(jobId);
      newJobs.push({
        id: jobId,
        fileName: file.name || (kind === "video" ? "動画ファイル" : "画像ファイル"),
        phase: "waiting",
        progressPercent: null,
        message: null,
        canRetry: false,
        kind,
      });
    }
    setImageJobs((previous) => [...previous, ...newJobs]);
    void processImageQueueRef.current();
  };

  const handleCancelImageJob = (jobId: string) => {
    const internal = imageJobInternalsRef.current.get(jobId);
    if (!internal) {
      return;
    }
    internal.cancelled = true;
    if (internal.queued) {
      internal.queued = false;
      imageQueueRef.current = imageQueueRef.current.filter((queuedId) => queuedId !== jobId);
      updateImageJob(jobId, {
        phase: "cancelled",
        progressPercent: null,
        message: "キャンセルしました。",
        canRetry: true,
      });
      return;
    }
    internal.cancelConversion?.();
    internal.abort?.();
  };

  const handleRetryImageJob = (jobId: string) => {
    const internal = imageJobInternalsRef.current.get(jobId);
    if (!internal || internal.queued || internal.active) {
      return;
    }
    internal.cancelled = false;
    internal.queued = true;
    imageQueueRef.current.push(jobId);
    updateImageJob(jobId, {
      phase: "waiting",
      progressPercent: null,
      message: null,
    });
    void processImageQueueRef.current();
  };

  const handleCloseImageJob = (jobId: string) => {
    const internal = imageJobInternalsRef.current.get(jobId);
    if (internal) {
      internal.queued = false;
      imageQueueRef.current = imageQueueRef.current.filter((queuedId) => queuedId !== jobId);
      internal.tracker.pos = null;
      imageTrackersRef.current = imageTrackersRef.current.filter(
        (tracker) => tracker !== internal.tracker,
      );
      imageJobInternalsRef.current.delete(jobId);
    }
    setImageJobs((previous) => previous.filter((job) => job.id !== jobId));
  };

  useEffect(() => {
    imageUnmountedRef.current = false;
    return () => {
      imageUnmountedRef.current = true;
      imageQueueRef.current = [];
      for (const internal of imageJobInternalsRef.current.values()) {
        internal.cancelled = true;
        internal.cancelConversion?.();
        internal.abort?.();
      }
    };
  }, []);

  const handleChooseHunk = (field: ConflictField, hunkIndex: number, choice: HunkChoice) => {
    const current = conflictRef.current;
    if (!current) {
      return;
    }

    const next = chooseHunk(current, field, hunkIndex, choice);
    updateConflict(next);
    setConflictError(null);

    void savePendingConflict(articleId, next).catch(() => {});
  };

  const handleResolveConflict = () => {
    const pending = conflictRef.current;
    const resolved = pending ? resolveConflict(pending) : null;
    // The resolution could not be stored while another tab owns the record.
    if (!pending || !resolved || otherTabEditingRef.current) {
      return;
    }

    const issue = formatFrontmatterIssue(
      articleType,
      resolved.frontmatterRaw,
      pending.remote.frontmatterRaw,
      isPublishedOnMainRef.current,
    );
    if (issue) {
      setConflictError(`Frontmatter に不備があります（${issue}）。`);
      return;
    }

    const newerRemote = remoteSeenDuringConflictRef.current;
    void clearPendingConflict(articleId).catch(() => {});
    updateConflict(null);
    updateSyncBlock(null);
    const unsynced = adoptContentOnRemote(resolved, pending.remote);
    showInHistory(resolved);
    if (unsynced) {
      editedLocallyRef.current = true;
    }

    if (newerRemote && newerRemote.revision !== pending.remote.revision) {
      reconcileRef.current(newerRemote);
    } else if (unsynced) {
      void saveToRemoteRef.current(true);
    }
  };

  const handleDiscardLocal = async () => {
    // The owning tab holds this article's record; discarding here would clear it under that tab.
    if (otherTabEditingRef.current) {
      return;
    }
    const wasMissing = remoteMissingRef.current || syncBlockRef.current?.kind === "missing";
    setDiscardError(null);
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
      setDiscardError(
        "端末内の未同期の変更を破棄できませんでした。内容はそのまま残っています。もう一度お試しください。",
      );
      return;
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
    showInHistory(latestContent.current);
    setFrontmatterRaw(currentRemote.frontmatterRaw);
    applyRemoteBody(currentRemote.body);
    updateHasUnsynced(false);
    clearSaveProblem();
    setLocalSavePending(false);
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
            formatApiErrorDisplay(parsed),
          ),
        );
        return;
      }

      const created = (await createRes.json()).data;
      const frontmatterToMove = latestContent.current.frontmatterRaw;
      let nextFrontmatter = frontmatterToMove;
      if (defaultSlugOf(articleId, nextFrontmatter) !== recreateSlug) {
        try {
          nextFrontmatter = editFrontmatterField(nextFrontmatter, "slug", recreateSlug);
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
    } catch {
      setRecreateError(NETWORK_ERROR_MESSAGE);
    } finally {
      setRecreating(false);
    }
  };

  const handleDiscardDraft = async () => {
    const activeClient = clientRef.current;
    if (!activeClient) {
      return;
    }
    if (
      !window.confirm(
        "下書きを破棄します。公開済み・非公開の記事は公開側の内容に戻り、未公開の新規下書きは一覧から外れます。編集内容は履歴に残ります。よろしいですか？",
      )
    ) {
      return;
    }

    setDiscarding(true);
    setDiscardError(null);
    try {
      if (differsFromRemote(latestContent.current, remoteRef.current)) {
        await saveToRemoteRef.current(true);
        if (differsFromRemote(latestContent.current, remoteRef.current)) {
          setDiscardError("未同期の変更を GitHub へ保存できなかったため、破棄を中止しました。");
          return;
        }
      }

      const res = await activeClient.api.articles.discard.$post({
        json: { id: articleId, revision: remoteRef.current.revision },
      });
      if (!res.ok) {
        const parsed = await parseApiErrorResponse(res);
        if (parsed.code === "NO_DRAFT" || parsed.code === "NOT_FOUND") {
          setDiscardError("この下書きは別の端末ですでに破棄されています。");
          return;
        }
        if (parsed.code === "REVISION_CONFLICT") {
          const latest = await fetchRemote(activeClient, articleId);
          if (latest) {
            runWhenNotComposing(() => reconcileRef.current(latest));
          }
          setDiscardError(
            "別の端末で更新されています。最新の内容を確認してから、もう一度破棄してください。",
          );
          return;
        }
        setDiscardError(formatApiErrorDisplay(parsed));
        return;
      }

      const { article } = (await res.json()).data;
      setDiscarded(true);
      pendingEdit.current = null;
      clearLocalTimers();
      clearRemoteTimers();
      updateConflict(null);
      void clearPendingConflict(articleId).catch(() => {});
      // The queued clear runs after any write still in flight, which would
      // otherwise land after it and bring the text back on reopen.
      const cleared = await enqueueClearUnsynced(articleId);
      if (!cleared) {
        setDiscardError(
          "下書きは破棄しましたが、この端末の未同期の変更を消せませんでした。再読み込みすると、破棄した内容が未同期の変更として戻ります。",
        );
        return;
      }
      clearSaveProblem();
      setLocalSavePending(false);
      updateHasUnsynced(false);
      tabSyncRef.current?.postCleared(articleId);
      onUnsyncedChange?.(articleId, false);
      onDraftDiscarded?.(article);
    } catch {
      setDiscardError(NETWORK_ERROR_MESSAGE);
    } finally {
      setDiscarding(false);
    }
  };

  const handleDuplicate = async (input: {
    slug: string;
    title?: string;
  }): Promise<string | null> => {
    const activeClient = clientRef.current;
    if (!activeClient || articleType === "page") {
      return "この記事は複製できません。";
    }

    // Checked before saving: a refused save opens the side sheet over the dialog.
    const issue = formatFrontmatterIssue(
      articleType,
      latestContent.current.frontmatterRaw,
      remoteRef.current.frontmatterRaw,
      isPublishedOnMainRef.current,
    );
    if (issue) {
      return `Frontmatter に不備があるため、複製を中止しました（${issue}）。`;
    }

    if (differsFromRemote(latestContent.current, remoteRef.current)) {
      await saveToRemoteRef.current(true);
      if (differsFromRemote(latestContent.current, remoteRef.current)) {
        return "未同期の変更を GitHub へ保存できなかったため、複製を中止しました。";
      }
    }

    try {
      const res = await activeClient.api.articles.duplicate.$post({
        json: { id: articleId, revision: remoteRef.current.revision, ...input },
      });
      if (res.ok) {
        onArticleDuplicated?.((await res.json()).data);
        return null;
      }

      const parsed = await parseApiErrorResponse(res);
      if (parsed.code === "REVISION_CONFLICT") {
        const latest = await fetchRemote(activeClient, articleId);
        if (latest) {
          runWhenNotComposing(() => reconcileRef.current(latest));
        }
        return "別の端末で更新されています。最新の内容を確認してから、もう一度複製してください。";
      }
      if (parsed.code === "NOT_FOUND") {
        return "複製元の記事が見つかりません。別の端末で破棄または削除された可能性があります。";
      }
      return describeCreateError(
        parsed.code,
        articleType,
        input.slug,
        formatApiErrorDisplay(parsed),
      );
    } catch {
      return NETWORK_ERROR_MESSAGE;
    }
  };

  const saveUnsyncedChangesFirst = async (action: string): Promise<string | null> => {
    if (!differsFromRemote(latestContent.current, remoteRef.current)) {
      return null;
    }
    const issue = formatFrontmatterIssue(
      articleType,
      latestContent.current.frontmatterRaw,
      remoteRef.current.frontmatterRaw,
      isPublishedOnMainRef.current,
    );
    if (issue) {
      return `Frontmatter に不備があるため、${action}を中止しました（${issue}）。`;
    }
    await saveToRemoteRef.current(true);
    return differsFromRemote(latestContent.current, remoteRef.current)
      ? `未同期の変更を GitHub へ保存できなかったため、${action}を中止しました。`
      : null;
  };

  const reconcileWithLatestRemote = async (activeClient: CmsRpcClient) => {
    const latest = await fetchRemote(activeClient, articleId);
    if (latest) {
      runWhenNotComposing(() => reconcileRef.current(latest));
    }
  };

  const loadBacklinksForDialog = async (): Promise<BacklinkPreparation> => {
    const activeClient = clientRef.current;
    if (!activeClient) {
      return { kind: "error", message: NETWORK_ERROR_MESSAGE };
    }
    // Capture before the fetch starts: the revision this preparation is
    // checked against. A poll landing while the fetch is in flight moves
    // remoteRef, but must not silently retarget the confirm (that poll is
    // exactly what the server's 409 is for). Cleared again on any failure
    // below, so a failed preparation can never confirm.
    backlinkPreparedRevisionRef.current = remoteRef.current.revision;
    try {
      const res = await activeClient.api.articles.backlinks.$get({ query: { id: articleId } });
      if (!res.ok) {
        backlinkPreparedRevisionRef.current = null;
        return {
          kind: "error",
          message: "バックリンクを取得できませんでした。影響を確認できないため、中止しました。",
        };
      }
      const backlinks = (await res.json()).data;
      return { kind: "ready", backlinks };
    } catch {
      backlinkPreparedRevisionRef.current = null;
      return { kind: "error", message: NETWORK_ERROR_MESSAGE };
    }
  };

  const preparePublish = async (): Promise<PublishPreparation> => {
    const activeClient = clientRef.current;
    if (!activeClient) {
      return { kind: "error", message: NETWORK_ERROR_MESSAGE };
    }
    publishPreparedRevisionRef.current = null;
    const saveError = await saveUnsyncedChangesFirst("公開");
    if (saveError) {
      return { kind: "error", message: saveError };
    }
    // Capture after the save-first step (which may have moved the revision)
    // but before the check fetch starts: a poll landing while that fetch is
    // in flight must not silently retarget the confirm. Cleared again on
    // any failure below, so a failed preparation can never confirm.
    publishPreparedRevisionRef.current = remoteRef.current.revision;
    try {
      const res = await activeClient.api.articles["publication-check"].$get({
        query: { id: articleId },
      });
      if (!res.ok) {
        publishPreparedRevisionRef.current = null;
        const parsed = await parseApiErrorResponse(res);
        return { kind: "error", message: formatApiErrorDisplay(parsed) };
      }
      const check = (await res.json()).data;
      return { kind: "ready", check };
    } catch {
      publishPreparedRevisionRef.current = null;
      return { kind: "error", message: NETWORK_ERROR_MESSAGE };
    }
  };

  const loadDeployStatus = async (commitSha: string): Promise<DeployStatusResult> => {
    const activeClient = clientRef.current;
    if (!activeClient) {
      throw new Error(NETWORK_ERROR_MESSAGE);
    }
    const res = await activeClient.api.articles["deploy-status"].$get({
      query: { commitSha },
    });
    if (!res.ok) {
      throw new Error("デプロイの状態を取得できませんでした。");
    }
    return (await res.json()).data;
  };

  const handlePublishConfirmed = async ({
    resetPublishDate,
  }: PublishOptions): Promise<PublishOutcome> => {
    const activeClient = clientRef.current;
    if (!activeClient) {
      return { kind: "error", message: NETWORK_ERROR_MESSAGE };
    }
    // Fail closed: without a prepared revision there is nothing the user
    // checked, so do not call the API at a guessed (latest) revision.
    const preparedRevision = publishPreparedRevisionRef.current;
    if (preparedRevision === null) {
      return {
        kind: "error",
        stale: true,
        message: "別の端末で更新されています。最新の内容を確認してから、もう一度公開してください。",
      };
    }
    try {
      const res = await activeClient.api.articles.publish.$post({
        json: {
          id: articleId,
          revision: preparedRevision,
          ...(resetPublishDate ? { resetPublishDate } : {}),
        },
      });
      if (res.ok) {
        const result = (await res.json()).data;
        onArticlePublished?.(result);
        return { kind: "success", commitSha: result.commitSha };
      }
      const parsed = await parseApiErrorResponse(res);
      if (parsed.code === "REVISION_CONFLICT") {
        // The checked revision is spent: the dialog drops its preparation
        // (stale) and the next confirm must prepare again.
        publishPreparedRevisionRef.current = null;
        await reconcileWithLatestRemote(activeClient);
        return {
          kind: "error",
          stale: true,
          message:
            "別の端末で更新されています。最新の内容を確認してから、もう一度公開してください。",
        };
      }
      if (parsed.code === "INVALID_FRONTMATTER") {
        return {
          kind: "error",
          message: formatApiErrorDisplay(parsed),
          issues: frontmatterIssuesFromDetails(parsed.details),
        };
      }
      return { kind: "error", message: formatApiErrorDisplay(parsed) };
    } catch {
      return { kind: "error", message: NETWORK_ERROR_MESSAGE };
    }
  };

  const handleUnpublishConfirmed = async (): Promise<UnpublishOutcome> => {
    const activeClient = clientRef.current;
    if (!activeClient) {
      return { kind: "error", message: NETWORK_ERROR_MESSAGE };
    }
    const preparedRevision = backlinkPreparedRevisionRef.current;
    if (preparedRevision === null) {
      return {
        kind: "error",
        stale: true,
        message:
          "別の端末で更新されています。最新の内容を確認してから、もう一度非公開化してください。",
      };
    }
    try {
      const res = await activeClient.api.articles.unpublish.$post({
        json: { id: articleId, revision: preparedRevision },
      });
      if (res.ok) {
        const result = (await res.json()).data;
        onArticleUnpublished?.(result);
        return { kind: "success", commitSha: result.commitSha };
      }
      const parsed = await parseApiErrorResponse(res);
      if (parsed.code === "NOT_PUBLISHED") {
        return {
          kind: "error",
          message: "この記事は公開済みではありません。最新の状態を確認してください。",
        };
      }
      if (parsed.code === "REVISION_CONFLICT") {
        backlinkPreparedRevisionRef.current = null;
        await reconcileWithLatestRemote(activeClient);
        return {
          kind: "error",
          stale: true,
          message:
            "別の端末で更新されています。最新の内容を確認してから、もう一度非公開化してください。",
        };
      }
      return { kind: "error", message: formatApiErrorDisplay(parsed) };
    } catch {
      return { kind: "error", message: NETWORK_ERROR_MESSAGE };
    }
  };

  const prepareDelete = async (): Promise<BacklinkPreparation> => {
    const saveError = await saveUnsyncedChangesFirst("削除");
    if (saveError) {
      return { kind: "error", message: saveError };
    }
    return loadBacklinksForDialog();
  };

  const handleDeleteConfirmed = async (): Promise<DeleteArticleOutcome> => {
    const activeClient = clientRef.current;
    if (!activeClient) {
      return { kind: "error", message: NETWORK_ERROR_MESSAGE };
    }
    const preparedRevision = backlinkPreparedRevisionRef.current;
    if (preparedRevision === null) {
      return {
        kind: "error",
        stale: true,
        message: "別の端末で更新されています。最新の内容を確認してから、もう一度削除してください。",
      };
    }
    try {
      const res = await activeClient.api.articles.delete.$post({
        json: { id: articleId, revision: preparedRevision },
      });
      if (res.ok) {
        const result = (await res.json()).data;
        // The text on screen is no longer a current article (like a discard),
        // so it is locked until the caller leaves this article.
        setDiscarded(true);
        pendingEdit.current = null;
        clearLocalTimers();
        clearRemoteTimers();
        updateConflict(null);
        void clearPendingConflict(articleId).catch(() => {});
        // Queued behind any write still in flight. The article is already
        // deleted on GitHub, so a failed local clear must not turn the
        // successful delete into a reported failure.
        const cleared = await enqueueClearUnsynced(articleId);
        if (cleared) {
          clearSaveProblem();
        }
        updateHasUnsynced(false);
        tabSyncRef.current?.postCleared(articleId);
        onUnsyncedChange?.(articleId, false);
        onArticleDeleted?.(result);
        return { kind: "success", commitSha: result.commitSha };
      }
      const parsed = await parseApiErrorResponse(res);
      if (parsed.code === "NOT_ON_MAIN") {
        return {
          kind: "error",
          message: "この記事は main にないため削除できません。下書きの破棄で扱ってください。",
        };
      }
      if (parsed.code === "NOT_FOUND") {
        return {
          kind: "error",
          message: "記事が見つかりませんでした。別の端末で削除された可能性があります。",
        };
      }
      if (parsed.code === "REVISION_CONFLICT") {
        backlinkPreparedRevisionRef.current = null;
        await reconcileWithLatestRemote(activeClient);
        return {
          kind: "error",
          stale: true,
          message:
            "別の端末で更新されています。最新の内容を確認してから、もう一度削除してください。",
        };
      }
      return { kind: "error", message: formatApiErrorDisplay(parsed) };
    } catch {
      return { kind: "error", message: NETWORK_ERROR_MESSAGE };
    }
  };

  const handleRestoreVersion = async (version: ArticleVersion): Promise<string | null> => {
    const activeClient = clientRef.current;
    if (!activeClient) {
      return NETWORK_ERROR_MESSAGE;
    }

    const movedSinceDiff = () => fileText(latestContent.current) !== historyText;
    const showLatestDiff = () => {
      setHistoryText(fileText(latestContent.current));
      return "別の端末またはタブで更新されています。最新の内容との差分を確認してから、もう一度復元してください。";
    };
    if (movedSinceDiff()) {
      return showLatestDiff();
    }

    setRestoring(true);
    try {
      if (differsFromRemote(latestContent.current, remoteRef.current)) {
        // Checked before saving: a refused save switches the side pane away from the history.
        const issue = formatFrontmatterIssue(
          articleType,
          latestContent.current.frontmatterRaw,
          remoteRef.current.frontmatterRaw,
          isPublishedOnMainRef.current,
        );
        if (issue) {
          return `未同期の変更を GitHub へ保存できないため、復元を中止しました（${issue}）。`;
        }

        await saveToRemoteRef.current(true);
        if (conflictRef.current) {
          return null;
        }
        if (movedSinceDiff()) {
          return showLatestDiff();
        }
        if (differsFromRemote(latestContent.current, remoteRef.current)) {
          return "未同期の変更を GitHub へ保存できなかったため、復元を中止しました。";
        }
      }

      const replaced = remoteRef.current;
      const result = await requestRestore(activeClient, version, {
        ...replaced,
        isPublishedOnMain: isPublishedOnMainRef.current,
      });
      if (result.kind === "failed") {
        return result.message;
      }
      if (result.kind === "moved") {
        const latest = await fetchRemote(activeClient, articleId);
        if (!latest) {
          return "別の端末で更新されていますが、最新の内容を取得できませんでした。しばらくしてから、もう一度復元してください。";
        }
        applyRemoteUpdate(latest);
        return showLatestDiff();
      }

      if (remoteRef.current.revision === replaced.revision) {
        const { doc } = result;
        applyRemoteUpdate({
          body: doc.body,
          frontmatterRaw: doc.frontmatterRaw,
          revision: doc.revision,
        });
        tabSyncRef.current?.postSynced(doc);
        onRemoteSynced?.(doc);
      }
      setHistoryText(fileText(latestContent.current));
      setHistoryKey((key) => key + 1);
      restoredRef.current = true;
      if (sidePane.isOverlay) {
        sidePane.setOpen(false);
      }
      return null;
    } finally {
      setRestoring(false);
    }
  };

  // Reusing a stored asset inserts at the cursor (ADR-072). While the text
  // on screen is not the editable draft (discarded, conflict), the
  // panel reports the insert as refused instead of writing into it.
  const handleInsertAsset = (key: string): boolean => {
    if (discarded || conflict !== null || otherTabEditingRef.current) {
      return false;
    }
    const view = getEditorView();
    if (!view) {
      return false;
    }
    const inserted = insertImageReference(view, view.state.selection.main.head, key);
    if (inserted && sidePane.isOverlay) {
      sidePane.setOpen(false);
    }
    if (inserted && !sidePane.isOverlay) {
      focusEditor();
    }
    return inserted;
  };

  const handleInsertUploadedAsset = (jobId: string) => {
    const job = imageJobs.find((item) => item.id === jobId);
    if (!job?.assetKey) {
      return;
    }
    if (handleInsertAsset(job.assetKey)) {
      updateImageJob(jobId, { inserted: true, message: null });
    }
  };

  const readCurrentArticleTitle = (): string => {
    const read = readFrontmatter(latestContent.current.frontmatterRaw);
    return read.ok && typeof read.fields.title === "string" ? read.fields.title : "";
  };

  const formatBodyOnSave = () => {
    const view = getEditorView();

    if (view !== null && !view.composing) {
      const { edits } = formatBody(view.state.doc.toString());

      // Atomic Editor's update listener reports the change synchronously, so
      // a save right after this already reads the formatted body.
      if (edits.length > 0) {
        view.dispatch({
          changes: edits,
          userEvent: "input.format",
          annotations: isolateHistory.of("full"),
        });
      }
    }
  };

  const handleManualSave = async () => {
    if (otherTabEditingRef.current) {
      return;
    }

    formatBodyOnSave();
    await saveToRemoteRef.current(true);
  };

  saveShortcutRef.current = () => {
    if (otherTabEditingRef.current) {
      return;
    }

    formatBodyOnSave();
    flushRef.current();
  };

  if (!resumed || !statusSlot || !menuSlot) {
    return <div className="p-4 text-sm text-muted-foreground">読み込み中…</div>;
  }

  const effectiveMissing = remoteMissing || syncBlock?.kind === "missing";
  const effectiveOnMain = onMain ?? articleStatus !== "draft";
  const saveDisabled =
    saving ||
    restoring ||
    effectiveMissing ||
    otherTabEditing ||
    syncPausedReason === "fatal" ||
    syncBlock?.kind === "conflict" ||
    syncBlock?.kind === "fatal";

  const syncStatus = saving
    ? { long: "GitHub に保存中…", short: "保存中…", tone: "bg-primary" }
    : hasUnsyncedChange
      ? localSavePending
        ? { long: "端末に未保存", short: "端末未保存", tone: "bg-warning" }
        : { long: "端末に保存済み・GitHub 待ち", short: "GitHub 待ち", tone: "bg-warning" }
      : effectiveMissing
        ? { long: "リモートに記事なし", short: "記事なし", tone: "bg-destructive" }
        : {
            long: lastRemoteSavedAt
              ? `GitHub と一致（${formatSaveClock(lastRemoteSavedAt)} 保存）`
              : "GitHub と一致",
            short: "一致",
            tone: "bg-success",
          };

  const firstFrontmatterIssueField =
    checkDraftFrontmatter(articleType, frontmatterRaw, remoteFrontmatterRaw, isPublishedOnMain)[0]
      ?.field ?? null;
  const statusActsAsSave = hasUnsyncedChange && Boolean(client) && !saveDisabled;

  const handleDangerousToggle = (event: FormEvent<HTMLDetailsElement>) => {
    setDangerousOpen(event.currentTarget.open);
  };
  const handleDangerousKeyDown = (event: ReactKeyboardEvent<HTMLDetailsElement>) => {
    if (event.key !== "Escape") {
      return;
    }
    if (dangerousMenuRef.current?.querySelector("dialog[open]")) {
      return;
    }
    setDangerousOpen(false);
    dangerousSummaryRef.current?.focus();
  };
  const handleDangerousMenuClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!(event.target as Element).closest?.("button")) {
      return;
    }

    // A closed <details> stops rendering its content, and Chromium applies
    // that to a modal dialog inside it too, top layer or not: the page went
    // inert behind an invisible dialog. So a dialog started here keeps the
    // menu open until it closes; other actions close the menu at once. The
    // check waits a task because the dialog opens from React's own handlers.
    setTimeout(() => {
      if (!dangerousMenuRef.current?.querySelector("dialog[open]")) {
        setDangerousOpen(false);
      }
    }, 0);
  };

  // The sr-only long form stays readable inside the save button too: the
  // button's aria-label overrides its contents for its own name, while the
  // live region around it announces state changes from this text.
  const renderSyncStatusContent = () => (
    <>
      <span aria-hidden="true" className="relative h-2 w-2 shrink-0">
        <span
          className={`block h-full w-full rounded-full transition-colors duration-200 ${syncStatus.tone}${saving ? " motion-safe:animate-pulse" : ""}`}
        />
        {matchedSync && syncPulseKey > 0 && (
          <span
            key={syncPulseKey}
            className="sync-match-pulse pointer-events-none absolute inset-0 rounded-full border-2 border-success"
          />
        )}
      </span>
      <span key={syncStatus.long} className="quiet-status-text inline-flex min-w-0">
        <span aria-hidden="true" title={syncStatus.long} className="truncate lg:hidden">
          {syncStatus.short}
        </span>
        <span className="hidden lg:inline">{syncStatus.long}</span>
        <span className="sr-only lg:hidden">{syncStatus.long}</span>
      </span>
    </>
  );

  const phoneStatus = statusActsAsSave ? (
    <span role="status" aria-live="polite" className="min-w-0">
      <button
        type="button"
        className="quiet-status inline-flex min-w-0 items-center gap-1.5 rounded-full bg-accent px-2.5 py-1 text-xs font-medium text-accent-foreground transition-colors hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`今すぐ GitHub に保存（状態：${syncStatus.long}）`}
        onClick={() => void handleManualSave()}
      >
        {renderSyncStatusContent()}
        <ArrowUp aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      </button>
    </span>
  ) : (
    <span
      className="quiet-status inline-flex min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-muted-foreground"
      role="status"
      aria-live="polite"
    >
      {renderSyncStatusContent()}
    </span>
  );

  const inHeaderRow = !sidePane.isOverlay;

  const duplicateAction =
    client && articleType !== "page" && !effectiveMissing ? (
      <span className={MENU_ITEM_CLASS}>
        <DuplicateArticleDialog
          type={articleType}
          disabled={discarding || discarded || saveDisabled}
          readSourceTitle={readCurrentArticleTitle}
          onDuplicate={handleDuplicate}
        />
      </span>
    ) : null;
  const publishAction = (
    <span
      className={
        inHeaderRow
          ? "inline-flex [&>button]:h-9 [&>button]:rounded-full [&>button]:border-foreground/15 [&>button]:bg-transparent [&>button]:px-4 [&>button]:font-normal [&>button]:hover:bg-accent"
          : MENU_ITEM_CLASS
      }
    >
      <PublishArticleDialog
        published={articleStatus === "published" && articleType !== "page"}
        disabled={discarding || discarded || saveDisabled}
        articleId={articleId}
        articleTitle={readCurrentArticleTitle()}
        onPrepare={preparePublish}
        onPublish={handlePublishConfirmed}
        onLoadDeployStatus={loadDeployStatus}
      />
    </span>
  );
  const unpublishAction =
    client && articleStatus === "published" && articleType !== "page" && !effectiveMissing ? (
      <span className={`${MENU_ITEM_CLASS} [&>button]:text-destructive`}>
        <UnpublishArticleDialog
          disabled={discarding || discarded || saveDisabled}
          articleId={articleId}
          articleTitle={readCurrentArticleTitle()}
          onPrepare={loadBacklinksForDialog}
          onUnpublish={handleUnpublishConfirmed}
        />
      </span>
    ) : null;
  const deleteAction =
    client && effectiveOnMain && !effectiveMissing ? (
      <span className={`${MENU_ITEM_CLASS} [&>button]:text-destructive`}>
        <DeleteArticleDialog
          disabled={discarding || discarded || saveDisabled}
          articleId={articleId}
          articleTitle={readCurrentArticleTitle()}
          onPrepare={prepareDelete}
          onDelete={handleDeleteConfirmed}
        />
      </span>
    ) : null;
  const discardAction = hasDraft ? (
    <Button
      size="sm"
      variant="ghost"
      className="w-full justify-start font-normal text-destructive"
      disabled={discarding || discarded || saveDisabled}
      onClick={() => void handleDiscardDraft()}
    >
      下書きを破棄
    </Button>
  ) : null;
  const articleInfoAction = (
    <Button
      size="sm"
      variant="ghost"
      className={
        inHeaderRow
          ? `h-9 rounded-full px-3 font-normal ${sidePane.open ? "bg-accent text-accent-foreground" : "text-muted-foreground"}`
          : "w-full justify-start font-normal"
      }
      // On a phone the sheet is a modal dialog in the top layer, out of reach of inert.
      disabled={discarding || discarded}
      aria-expanded={sidePane.open}
      onClick={(event) => {
        if (sidePane.open) {
          sidePane.setOpen(false);
          return;
        }
        openSidePane(event.currentTarget);
      }}
    >
      記事情報
    </Button>
  );

  const hasPublicationActions = Boolean(
    publishAction || unpublishAction || deleteAction || discardAction,
  );

  const phoneMenu = (
    <>
      {inHeaderRow && publishAction}
      {inHeaderRow && articleInfoAction}
      <details
        ref={dangerousMenuRef}
        className="motion-details relative"
        open={dangerousOpen}
        onToggle={handleDangerousToggle}
        onKeyDown={handleDangerousKeyDown}
      >
        <summary
          ref={dangerousSummaryRef}
          aria-label="その他の操作"
          className="inline-flex h-9 w-9 pointer-coarse:w-11 cursor-pointer list-none items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground [&::-webkit-details-marker]:hidden"
        >
          <MoreHorizontal aria-hidden="true" className="h-5 w-5" />
          <span className="sr-only">その他</span>
        </summary>
        <div
          className="motion-popover absolute right-0 top-full z-30 mt-2 flex w-max min-w-44 flex-col gap-1 rounded-xl border border-border/60 bg-popover p-2 shadow-lg"
          onClickCapture={handleDangerousMenuClickCapture}
        >
          {!inHeaderRow && articleInfoAction}
          {inHeaderRow && client && (
            <>
              <ImageUploadButton
                ariaLabel="画像をアップロード"
                variant="ghost"
                size="sm"
                className="w-full justify-start font-normal"
                onImagesSelected={(files) => enqueueImageFilesRef.current(files)}
              >
                画像をアップロード
              </ImageUploadButton>
              <ImageUploadButton
                ariaLabel="動画をアップロード"
                accept={VIDEO_FILE_ACCEPT}
                variant="ghost"
                size="sm"
                className="w-full justify-start font-normal"
                onImagesSelected={(files) => enqueueImageFilesRef.current(files)}
              >
                動画をアップロード
              </ImageUploadButton>
            </>
          )}
          {!inHeaderRow && (
            <span className="px-3 py-2 text-sm text-muted-foreground tabular-nums">
              <DocumentCountShort count={count} />
            </span>
          )}
          {duplicateAction && (
            <>
              <hr className="border-border/60" />
              {duplicateAction}
            </>
          )}
          {(inHeaderRow
            ? Boolean(unpublishAction || deleteAction || discardAction)
            : hasPublicationActions) && (
            <>
              <hr className="border-border/60" />
              {!inHeaderRow && publishAction}
              {unpublishAction}
              {deleteAction}
              {discardAction}
            </>
          )}
        </div>
      </details>
    </>
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      onClickCapture={(event) => {
        if (!leaveNeedsConfirmation) {
          return;
        }
        const anchor = (event.target as Element | null)?.closest?.(
          "a[href]",
        ) as HTMLAnchorElement | null;
        if (!anchor || !shouldAskBeforeStorageLeave(event, anchor)) {
          return;
        }
        if (!confirmLeaveWhenStorageSaveFailed(true)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      {createPortal(phoneStatus, statusSlot)}
      {createPortal(phoneMenu, menuSlot)}
      <div className="quiet-notices relative text-xs empty:hidden">
        <div className="mx-auto flex w-full max-w-[var(--atomic-editor-measure)] flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2 empty:hidden lg:px-8">
          {discardError && (
            <span role="alert" className="text-destructive">
              {discardError}
            </span>
          )}
          {storageProblem === "load" && (
            <span role="alert" className="text-destructive">
              端末の保存領域を読み込めません。リモートの内容を表示しています。
            </span>
          )}
          {storageProblem === "save" && (
            <span role="alert" className="text-destructive">
              端末に保存できませんでした。このまま閉じると編集が失われます。
              <Button
                size="sm"
                variant="outline"
                className="ml-2"
                onClick={() => void handleCopyArticleText()}
              >
                本文と Frontmatter をコピー
              </Button>
              {copyNotice && (
                <span role="status" className="ml-2">
                  {copyNotice}
                </span>
              )}
            </span>
          )}
          {otherTabOpen && !otherTabEditing && (
            <span role="status" className="text-muted-foreground">
              別タブでも同じ記事を開いています。
            </span>
          )}
          {syncBlock?.kind === "conflict" && !conflict && (
            <span role="alert" className="text-destructive">
              リモートが更新されています。最新の内容を取得でき次第、端末内の内容と統合します（自動保存を停止中）。
            </span>
          )}
          {(syncBlock?.kind === "auth" || syncPausedReason === "auth") && (
            <span role="alert" className="text-destructive">
              認証が切れています。端末内の変更を保持したまま自動保存を停止しました。
              <Button
                size="sm"
                variant="outline"
                className="ml-2"
                onClick={() => void handleRelogin()}
              >
                再ログインする
              </Button>
            </span>
          )}
          {syncBlock?.kind === "unavailable" && (
            <span role="alert" className="text-destructive">
              GitHub に一時的に接続できません。しばらくして自動再試行します。
            </span>
          )}
          {syncBlock?.kind === "invalid-frontmatter" && (
            <span role="alert" className="text-destructive">
              {syncBlock.parts.code === "PAYLOAD_TOO_LARGE"
                ? "記事が大きすぎるため自動保存を一時停止しています。"
                : "Frontmatter に不備があるため GitHub への自動保存を一時停止しています。"}
              <ApiErrorText parts={syncBlock.parts} />
              {syncBlock.parts.code !== "PAYLOAD_TOO_LARGE" && (
                <Button
                  size="sm"
                  variant="outline"
                  className="ml-2"
                  onClick={(event) =>
                    openFrontmatterForIssue(firstFrontmatterIssueField, event.currentTarget)
                  }
                >
                  記事情報で修正
                </Button>
              )}
            </span>
          )}
          {syncBlock?.kind === "fatal" && (
            <span role="alert" className="text-destructive">
              同期を停止しました。
              <ApiErrorText parts={syncBlock.parts} />
            </span>
          )}
        </div>
        {effectiveMissing && (
          <div className="mx-auto w-full max-w-[var(--atomic-editor-measure)] px-5 py-2 lg:px-8">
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
          </div>
        )}
      </div>

      {conflict && (
        <div
          ref={conflictRegionRef}
          tabIndex={-1}
          className="flex min-h-0 flex-1 flex-col outline-none"
        >
          <ConflictResolutionView
            conflict={conflict}
            error={conflictError}
            saving={saving}
            canResolve={resolveConflict(conflict) !== null && !otherTabEditing}
            resolveDisabledReason={
              otherTabEditing ? "別タブで同じ記事を編集中のため、解決して保存できません。" : null
            }
            onChoose={handleChooseHunk}
            onResolve={handleResolveConflict}
          />
        </div>
      )}

      {otherTabEditing && (
        <div
          role="alert"
          className="notice-enter border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm font-medium text-destructive"
        >
          別タブで同じ記事を編集中のため、このタブでは編集できません。編集するには、もう一方のタブを閉じるか、編集中扱いが解除されるのを待ってください。
          {localSavePending && hasUnsyncedChange && (
            <span className="block pt-1">
              このタブの入力はまだ保存されていません。
              <Button
                size="sm"
                variant="outline"
                className="ml-2"
                onClick={() => void handleCopyArticleText()}
              >
                本文と Frontmatter をコピー
              </Button>
              {copyNotice && (
                <span role="status" className="ml-2">
                  {copyNotice}
                </span>
              )}
            </span>
          )}
        </div>
      )}

      {/* inert while restoring: typing would race the text being replaced (ADR-061). */}
      {/* inert while another tab edits: frontmatter and the side panes accept no input either (ADR-086 Decision 2). */}
      <div
        className="flex min-h-0 flex-1"
        hidden={conflict !== null}
        inert={discarding || discarded || restoring || otherTabEditing}
      >
        <div className="group/editing flex min-h-0 min-w-0 flex-1 flex-col overflow-x-clip">
          <div data-pane-flip-body className="article-scroll min-h-0 flex-1 overflow-y-auto">
            <ArticleTitleField
              frontmatterRaw={frontmatterRaw}
              readOnly={otherTabEditing}
              onChange={(raw) => {
                setFrontmatterRaw(raw);
                handleContentChange({ frontmatterRaw: raw });
              }}
              onEnter={() => handleRef.current?.focus()}
            />
            <div className="article-enter-body">
              <AtomicCodeMirrorEditor
                key={articleId}
                documentId={articleId}
                markdownSource={resumed.body}
                readOnly={otherTabEditing}
                onMarkdownChange={(body) => handleContentChange({ body })}
                editorHandleRef={handleRef}
                extensions={editorExtensions}
              />
            </div>
          </div>
          <MarkdownToolbar
            editorHandleRef={handleRef}
            onImagesSelected={client ? (files) => enqueueImageFilesRef.current(files) : undefined}
            onVideosSelected={client ? (files) => enqueueImageFilesRef.current(files) : undefined}
          />
        </div>

        <ResponsivePane
          pane={sidePane}
          side="bottom"
          label="記事情報"
          className="w-80 overflow-y-auto border-l border-border/60 bg-card/40"
        >
          <div className="sticky top-0 z-10 flex items-end border-b border-border/60 bg-card px-2">
            <SlidingTabBar
              ariaLabel="表示する情報"
              tabs={[...SIDE_TABS, ...(client ? CLIENT_SIDE_TABS : [])].map(({ tab, label }) => ({
                value: tab,
                label,
              }))}
              value={sideTab}
              onChange={(value) => {
                const tab = value as SideTab;
                setSideTab(tab);
                if (tab === "backlinks") {
                  onRefreshBacklinks?.();
                }
                if (tab === "history") {
                  setHistoryText(fileText(latestContent.current));
                }
              }}
              containerClassName="min-w-0 flex-1 overflow-x-auto pr-8 [mask-image:linear-gradient(to_right,black_calc(100%-2rem),transparent)]"
            />
            {sidePane.isOverlay && (
              <Button
                variant="ghost"
                size="icon"
                className="shrink-0"
                onClick={() => sidePane.setOpen(false)}
                aria-label="記事情報を閉じる"
              >
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>

          {/* Hidden rather than unmounted, so a half-typed YAML edit survives a look at the outline. */}
          <div className="tab-panel" hidden={sideTab !== "frontmatter"}>
            <FrontmatterPanel
              articleId={articleId}
              articleType={articleType}
              frontmatterRaw={frontmatterRaw}
              remoteFrontmatterRaw={remoteFrontmatterRaw}
              isPublishedOnMain={isPublishedOnMain}
              tagSuggestions={tagSuggestions}
              onChange={(raw) => {
                setFrontmatterRaw(raw);
                handleContentChange({ frontmatterRaw: raw });
              }}
            />
          </div>
          <div className="tab-panel" hidden={sideTab !== "outline"}>
            <OutlinePanel
              headings={outline.headings}
              onSelect={(heading) => {
                // On a touch device that close must not hand focus back to the
                // editor either, or the keyboard would cover the heading.
                if (sidePane.isOverlay) {
                  if (isCoarsePointer()) {
                    suppressSheetFocusRef.current = true;
                  }
                  sidePane.setOpen(false);
                }
                outline.jumpTo(heading);
              }}
            />
          </div>
          <div className="tab-panel" hidden={sideTab !== "backlinks"}>
            <BacklinksPanel
              backlinks={backlinks.articles}
              failed={backlinks.failed}
              onRetry={onRefreshBacklinks}
            />
          </div>
          {client && sideTab === "history" && (
            <div className="tab-panel">
              <HistoryView
                key={historyKey}
                client={client}
                articleId={articleId}
                currentText={historyText}
                onRestore={handleRestoreVersion}
                // Another tab's unsynced edits are not in the text this tab would replace.
                restoreDisabled={saveDisabled || discarding || discarded || otherTabEditing}
              />
            </div>
          )}
          <div className="tab-panel" hidden={sideTab !== "assets"}>
            {client && (
              <AssetPanel
                client={client}
                active={sideTab === "assets"}
                refreshToken={assetRefreshToken}
                onInsert={handleInsertAsset}
                onAuthExpired={onAuthExpired}
              />
            )}
          </div>
        </ResponsivePane>
      </div>

      <ImageUploadStatus
        jobs={imageJobs}
        onCancel={handleCancelImageJob}
        onRetry={handleRetryImageJob}
        onClose={handleCloseImageJob}
        onInsertAsset={handleInsertUploadedAsset}
      />

      <div className="quiet-chrome hidden justify-end px-6 py-2 text-xs text-muted-foreground lg:flex">
        <DocumentCountLong count={count} />
      </div>
    </div>
  );
}
