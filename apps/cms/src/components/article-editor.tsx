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
} from "@cms/api-contract/schemas";
import { isolateHistory } from "@codemirror/commands";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ArrowUp, ImagePlus, MoreHorizontal, Video, X } from "lucide-react";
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
import { Badge } from "@/components/ui/badge";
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
import { textlintExtension, type TextlintWorkerLike } from "@/lib/textlint";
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

// ADR-039 & ADR-060: local IndexedDB and remote GitHub auto-save intervals.
export const LOCAL_SAVE_DELAY_MS = 500;
const LOCAL_SAVE_MAX_WAIT_MS = 5_000;
const REMOTE_SAVE_DELAY_MS = 30_000;
const REMOTE_SAVE_MAX_WAIT_MS = 5 * 60 * 1000;
export { BACKOFF_INITIAL_MS, BACKOFF_MAX_MS };

const STORAGE_SAVE_LEAVE_MESSAGE =
  "端末に保存できていない編集があります。移動すると、端末に書けていない入力は失われます。移動しますか？";

// Set when an in-app confirmation already approved leaving, so the
// beforeunload handler for the following full-page navigation does not ask a
// second time (ADR-086 Decision 3). The beforeunload handler consumes it.
//
// The flag must not outlive one navigation attempt: a click that turns out
// not to unload this page (the handler is bypassed by a later preventDefault,
// or the "navigation" was in-page after all) would otherwise leave it set and
// let the next real close slip through without asking. So arming the flag
// schedules a rollback on the next tick, cancelled only when the page
// actually starts unloading (pagehide, registered by the editor's
// beforeunload effect) — by then beforeunload has consumed the flag anyway.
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

/**
 * The leave confirmation shown only while the device save is failing
 * (ADR-086 Decision 3). Returns whether the caller may leave.
 */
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

/**
 * Whether an anchor click is a plain in-page navigation that unloads this
 * document — the only kind the storage-failure confirmation applies to.
 * New-tab/window clicks (target, modifiers, middle button), downloads and
 * same-page hash jumps leave this page (and its unsaved input) untouched, so
 * they must neither ask nor arm the leave confirmation.
 */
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
  } catch {
    // An unparseable href cannot be a same-page jump; treat it as leaving.
  }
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
  // How long another tab's edit lock lasts without hearing from it; a
  // crashed tab never says goodbye.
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

/** One editor image or video upload's retry state, kept out of React state (ADR-070, ADR-080). */
interface InternalImageJob {
  tracker: ImageInsertTracker;
  /** The picked file, kept so a failed conversion can retry from scratch. */
  file: File;
  kind: "image" | "video";
  blob: Blob | null;
  /** The converted video's SHA-256, computed once conversion succeeds (ADR-080). */
  sha256: string | null;
  idempotencyKey: string | null;
  abort: (() => void) | null;
  /** Cancels an in-flight video conversion; images convert too fast to cancel (ADR-080). */
  cancelConversion: (() => void) | null;
  cancelled: boolean;
  /** In the queue, waiting for the jobs ahead of it. */
  queued: boolean;
  /** Converting or sending right now. */
  active: boolean;
}

const SIDE_TABS = [
  { tab: "frontmatter", label: "Frontmatter" },
  { tab: "outline", label: "アウトライン" },
  { tab: "backlinks", label: "バックリンク" },
] as const;
// These two are rendered only with a client (ADR-072, ADR-061).
const CLIENT_SIDE_TABS = [
  { tab: "assets", label: "画像" },
  { tab: "history", label: "変更履歴" },
] as const;
type SideTab = (typeof SIDE_TABS | typeof CLIENT_SIDE_TABS)[number]["tab"];

// Plain text rows in the "…" menu: the triggers are outline buttons elsewhere,
// and a box around each one made the menu look like a stack of wide buttons.
const MENU_ITEM_CLASS =
  "[&>button]:w-full [&>button]:justify-start [&>button]:border-transparent [&>button]:bg-transparent [&>button]:font-normal [&>button]:hover:bg-accent";

interface ArticleEditorProps {
  articleId: string;
  articleType: ArticleType;
  remote: RemoteArticle;
  /** Other articles, for `[[` completion and tag suggestions. */
  articles?: ArticleSummary[];
  backlinks?: { articles: ArticleSummary[] | null; failed: boolean };
  onUnsyncedChange?: (articleId: string, hasUnsyncedChange: boolean) => void;
  /** Reports a failing device save so the page can guard article switching (ADR-086 Decision 3). */
  onStorageSaveProblemChange?: (hasStorageSaveProblem: boolean) => void;
  editorHandleRef?: RefObject<AtomicCodeMirrorEditorHandle | null>;
  client?: CmsRpcClient;
  /** Synced image settings (ADR-073); the defaults apply until they load. */
  imageSettings?: CmsSettings["image"];
  /** Synced textlint rule overrides (ADR-073); merged over the built-in config when non-empty (ADR-078). */
  textlintRules?: CmsSettings["textlint"]["rules"];
  /** Worker factory for textlint (ADR-078); tests inject a fake, production uses the generated worker. */
  textlintCreateWorker?: () => TextlintWorkerLike;
  /** Synced video settings (ADR-073, ADR-080); the defaults apply until they load. */
  videoSettings?: CmsSettings["video"];
  /**
   * The video converter to use (ADR-080). Production leaves this unset so
   * `mediabunny` loads on demand; DOM tests inject a fake conversion.
   */
  videoConversionEnv?: VideoConversionEnv;
  syncTimings?: Partial<SyncTimings>;
  remoteMissing?: boolean;
  /** Whether the remote is a draft, which is what a discard can close. */
  hasDraft?: boolean;
  /** Publication state on main (ADR-082); decides the publish and unpublish actions. */
  articleStatus?: ArticleStatus;
  /**
   * Whether the article exists on main (ADR-082); decides the delete action, since
   * an article on main may be neither published nor unpublished yet. Omitted,
   * it falls back to the publication state for callers that only know that.
   */
  onMain?: boolean;
  isPublishedOnMain?: boolean;
  syncPausedReason?: "auth" | "fatal" | null;
  onRemoteSynced?: (doc: ArticleDocument) => void;
  onArticleRecreated?: (doc: ArticleDocument) => void;
  onArticleDuplicated?: (doc: ArticleDocument) => void;
  /** `article` is what remains on main, or `null` when the draft never reached it. */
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
  /**
   * True only while the resumed body is on screen (ADR-074). Until then the
   * editor shows its loading placeholder and holds no handle, so a caller
   * reading the body (the preview) must wait instead of falling back to the
   * remote text and losing unsynced edits.
   */
  onEditorReadyChange?: (ready: boolean) => void;
  /**
   * Asks the page to close whatever hides the editor (the preview, ADR-074)
   * before a sheet opens from the header portals while it is hidden (#108).
   * The editor stays mounted either way.
   */
  onRevealEditor?: () => void;
  /**
   * ADR-090 Decisions 1-3: the phone page header's hosts for the save status
   * and the "…" menu. Null until the header mounts; the edit page always
   * provides both, and on a phone they are the status/menu's only home.
   */
  statusSlot?: HTMLElement | null;
  menuSlot?: HTMLElement | null;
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

/** The `issues` a 422 publish refusal carries in its error details (ADR-082). */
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
  statusSlot = null,
  menuSlot = null,
}: ArticleEditorProps) {
  const timings = useMemo<SyncTimings>(
    () => ({ ...DEFAULT_SYNC_TIMINGS, ...syncTimings }),
    [syncTimings],
  );
  const timingsRef = useRef(timings);
  timingsRef.current = timings;

  const clientRef = useRef(client);
  clientRef.current = client;
  // The image queue runs from a ref-held loop, so it reads the latest
  // settings through here rather than the render that started it.
  const imageSettingsRef = useRef(imageSettings);
  imageSettingsRef.current = imageSettings;
  // Same ref pattern as image settings: the textlint extension is created
  // once, so it reads the latest synced rules and worker factory through refs.
  const textlintRulesRef = useRef(textlintRules);
  textlintRulesRef.current = textlintRules;
  const textlintCreateWorkerRef = useRef(textlintCreateWorker);
  textlintCreateWorkerRef.current = textlintCreateWorker;
  // The video queue reads its settings and converter the same way (ADR-080).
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
  // True only for input typed in this tab. Text restored from IndexedDB is
  // unsynced without this tab having edited, so it must not claim the lock.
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
  // True between an edit and its IndexedDB write landing, so the status can
  // tell "not yet on this device" from "on this device, waiting for GitHub".
  const [localSavePending, setLocalSavePending] = useState(false);
  // Ref mirror for callbacks that read it outside the render that set it
  // (the re-login path deciding whether yielded input is still unsaved).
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
  // Lifts the failed-save warning once the danger it names is gone (the
  // unsynced text reached GitHub, was discarded, or its record was deleted).
  // Callers decide eligibility; a failed IndexedDB delete must not call this.
  const clearSaveProblem = useCallback(() => {
    setStorageProblem((problem) => (problem === "save" ? null : problem));
  }, []);
  const [syncBlock, setSyncBlockState] = useState<SyncBlock | null>(null);
  const syncBlockRef = useRef<SyncBlock | null>(null);
  const updateSyncBlock = useCallback((next: SyncBlock | null) => {
    syncBlockRef.current = next;
    setSyncBlockState(next);
  }, []);

  // The moment the status becomes "GitHub と一致" gets one pulse from the dot.
  // Tracking the transition (rather than rendering on the state) keeps the
  // first paint pulse-free: the ref starts at the first render's own state.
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

  // The revision each open confirm dialog is prepared against, captured
  // before its preparation fetch starts. Polling can move remoteRef while
  // a dialog is open or preparing; confirming must send the checked
  // revision so a moved remote answers 409 (stale) instead of being acted
  // on unseen, and null (failed or invalidated preparation) never confirms.
  // The backlink dialogs (unpublish, delete) share one slot because only
  // one of them can be open, and prepared, at a time.
  const publishPreparedRevisionRef = useRef<string | null>(null);
  const backlinkPreparedRevisionRef = useRef<string | null>(null);

  // Set only when recreating left edits unsynced against the new draft: the
  // missing-guard effect below resumes auto-save for that case alone, once
  // the caller hands back the recreated article, and not for an article
  // that merely reappears through polling.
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
  // Set once GitHub has closed the draft: the text on screen is history now and must not be edited.
  const [discarded, setDiscarded] = useState(false);
  const [discardError, setDiscardError] = useState<string | null>(null);

  const { count, extension: countExtension } = useDocumentCount(resumed?.body ?? "");
  const ownEditorHandleRef = useRef<AtomicCodeMirrorEditorHandle | null>(null);
  const handleRef = editorHandleRef ?? ownEditorHandleRef;

  // Reports readiness with the resumed body (ADR-074): false while the
  // loading placeholder is shown and again on unmount or article switch
  // (the remount under a new key runs this cleanup first).
  const editorReady = resumed !== null;
  useEffect(() => {
    onEditorReadyChange?.(editorReady);
    return () => onEditorReadyChange?.(false);
  }, [editorReady, onEditorReadyChange]);

  // ADR-070 image uploads: files queue behind one another, and every queued
  // file carries the insert position it started from until it is inserted.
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
  // Bumped after each successful upload so an open asset panel reloads (ADR-072).
  const [assetRefreshToken, setAssetRefreshToken] = useState(0);
  // The text compared with each version, fixed when the history opens; the editor is hidden meanwhile.
  // What the history tab compares versions with: the text when the tab was
  // opened, kept in step with typing (see handleContentChange).
  const [historyText, setHistoryText] = useState("");
  // Bumped after a restore so the history starts over with the new version.
  const [historyKey, setHistoryKey] = useState(0);
  const [restoring, setRestoring] = useState(false);
  // ADR-086 Decision 6: on narrow screens the publish/discard/delete actions
  // live in this menu instead of beside Save. On desktop the menu is always
  // expanded (see the header render), so this only answers for the overlay.
  const [dangerousOpen, setDangerousOpen] = useState(false);
  // ADR-100: with the page's header slots the status and the "…" menu live in
  // that one row at every width, so the menu is a real disclosure there too,
  // not only on a phone.
  const headerSlots = statusSlot !== null && menuSlot !== null;
  const menuControlled = sidePane.isOverlay || headerSlots;
  const dangerousMenuRef = useRef<HTMLDetailsElement>(null);
  const dangerousSummaryRef = useRef<HTMLElement>(null);
  // A Frontmatter field (or "__yaml") the editor should focus once the side
  // pane shows it, so a blocked save leads straight to the field to fix.
  const [pendingFrontmatterFocus, setPendingFrontmatterFocus] = useState<string | null>(null);
  const focusEditor = useCallback(() => {
    try {
      handleRef.current?.focus();
    } catch {
      // A hidden or unmounted editor cannot take focus; nothing to return to.
    }
  }, [handleRef]);

  const wasSidePaneRef = useRef({ open: sidePane.open, isOverlay: sidePane.isOverlay });
  // An outline jump on a touch device closes the sheet without focusing the
  // editor (that would raise the keyboard over the heading, ux-editor.md).
  const suppressSheetFocusRef = useRef(false);

  // Closing the phone sheet returns focus to the body being edited, which
  // the dialog's own restore (to the 記事情報 button) would otherwise keep.
  // Views that replaced the editor (history, conflict) take focus instead.
  // Both the previous open and the previous overlay matter: before the
  // width is known the pane reads as a desktop pane, open, so the first
  // narrow render (or a rotation to narrow) looks like open→closed without
  // the sheet ever having been closed by the user.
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

  // The その他 menu is a disclosure, not a modal: a tap outside it closes
  // it, so it never stays covering the body after its dialog is cancelled.
  // (Starting a dialog from the menu closes it in the panel's onClickCapture,
  // and Esc is handled on the details element itself.)
  useEffect(() => {
    if (!dangerousOpen || !menuControlled) {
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
  }, [dangerousOpen, menuControlled]);

  // A dialog started from the menu kept the menu open under it; when the
  // dialog closes, the menu closes too. The dialog then refocuses its own
  // trigger, which sits inside the now-closed menu, so focus lands on the
  // summary that can reopen it instead. The focus is deferred one microtask
  // so it runs after the dialog's own close handler has had its say.
  useEffect(() => {
    const closeMenuOnDialogClose = (event: Event) => {
      const menu = dangerousMenuRef.current;
      if (
        menuControlled &&
        menu &&
        event.target instanceof HTMLDialogElement &&
        menu.contains(event.target)
      ) {
        setDangerousOpen(false);
        queueMicrotask(() => dangerousSummaryRef.current?.focus());
      }
    };
    document.addEventListener("close", closeMenuOnDialogClose, true);
    return () => document.removeEventListener("close", closeMenuOnDialogClose, true);
  }, [menuControlled]);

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
  // A restore replaces the body, and its button is gone afterwards. The focus
  // waits for the render that lifts the editor's inert.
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

  // ADR-076: pasted/dropped URLs become Markdown links once the server
  // returns a title. Web only, so the extension exists only with a client;
  // the resolver reads the client through its ref so the extension itself
  // stays stable across renders.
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

  // ADR-078: textlint warnings from the generated browser worker. Web only,
  // like the link-title extension above, so it exists only with a client;
  // the worker is created lazily on first lint and rules are read through
  // the ref, keeping the extension stable across renders.
  const textlintLintExtension = useMemo(
    () =>
      hasClient
        ? textlintExtension({
            createWorker: () =>
              textlintCreateWorkerRef.current?.() ??
              (new Worker("/textlint/textlint-worker.js") as unknown as TextlintWorkerLike),
            getRules: () => textlintRulesRef.current,
          })
        : null,
    [hasClient],
  );

  // ADR-071: wiki image embeds render below their source line. The
  // extension is a module-level StateField, so this reference is stable.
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

  // Settles when the last queued IndexedDB write or delete does, so a discard
  // can clear the record after it. Resolves to whether that operation landed,
  // which the re-login path (ADR-086 Context) needs before it reloads.
  const localWriteRef = useRef<Promise<boolean>>(Promise.resolve(true));

  // Every write and delete of the unsynced record goes through this one
  // chain, in call order: a clear cannot overtake a write queued before it,
  // and a write queued after a clear cannot be erased by that clear. The
  // chain never rejects, so one failed operation cannot jam the ones behind it.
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
  const saveShortcutRef = useRef<() => void>(() => {});

  // One backoff booking for both unavailable paths (an HTTP answer and a
  // thrown network error): count the failure, show the retry state, and
  // hold the next attempt until the computed delay (Retry-After-aware).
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

  // Opens the Frontmatter tab and focuses the first field that blocks the
  // save (or the YAML box when the issue has no field, e.g. broken YAML).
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
          // Stays shown if the newer remote cannot be fetched now; polling
          // delivers it later and merges through applyRemoteUpdate.
          updateSyncBlock({ kind: "conflict" });
          const latest = await fetchRemote(activeClient, articleId);
          if (latest) {
            runWhenNotComposing(() => reconcileRef.current(latest));
          }
          return;
        }
        if (action.kind === "invalid-frontmatter") {
          updateSyncBlock({ kind: "invalid-frontmatter", parts: action.parts });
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
          // The save-failure warning lifts only once the device record is
          // actually gone; a failed delete leaves it in place.
          if (cleared) {
            clearSaveProblem();
          }
        } else {
          // Text typed while the clear was in flight is newer than the save:
          // keep it unsynced and record it behind the clear on the queue.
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

  // Takes content as the device text on top of remote, as if it had been
  // typed there, so it is stored and sent like any other unsynced change.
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
      // Losing the stored progress only costs re-choosing; the unsynced
      // change itself is kept in its own record.
      void savePendingConflict(articleId, pending).catch(() => {});
    },
    [articleId, clearRemoteTimers, updateConflict, updateSyncBlock],
  );

  // Merges the device text into a remote that moved on since the base
  // (ADR-060). Callers run it outside IME composition.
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
          // Text typed while the clear was in flight is not on the device yet.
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

  // Initial load happens once per articleId; subsequent remote updates go through applyRemoteUpdate.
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

    // Private windows and blocked site data reject IndexedDB. The remote body
    // is already in hand, so the article stays editable instead of waiting.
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

      // Restored text alone does not claim the article (ADR-093); nothing
      // typed in this tab yet, so this announcement is never a lock claim.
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
    // Only the recreate path resumes auto-save from here: its own
    // scheduleRemoteSave call ran while the missing guard still blocked it,
    // so the retry is owed once the caller hands back the recreated article.
    // An article that merely reappears through polling gets no new route.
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
      // Two tabs that both typed before hearing of each other would hold each
      // other forever; the lower tab id keeps the article and says so.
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
      // Restored-only text is not this tab's input to resume: the tab that
      // let go may have discarded it, so claiming and resending it would
      // resurrect text the editing tab chose to drop (ADR-093).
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

  // ADR-086 Decision 3: only while the device save keeps failing does leaving
  // need a confirmation. ADR-060's no-beforeunload decision assumed the save
  // succeeds, so it is lifted exactly for that failure window and put back
  // once a save lands. ADR-095 extends the same confirmation to a yielded
  // tab whose pre-yield input exists only in memory (Decision 2 shows the
  // banner and copy-out for that input, but defines no leave confirmation).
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
    // Marks an unload that a confirmed navigation actually started, so the
    // confirmation flag's next-tick rollback does not undo it mid-flight.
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
    // A read-only tab's flush returns without writing (the owning tab holds
    // the record), so input this tab typed before yielding would be misread
    // as saved and lost on reload. While its device write is still pending,
    // it counts as not saved and gets Decision 3's confirmation instead.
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

  // ADR-086 Decision 3: while the device save fails, the whole article
  // (frontmatter included) can be copied out by hand.
  const handleCopyArticleText = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(fileText(latestContent.current));
      setCopyNotice("コピーしました。");
    } catch {
      setCopyNotice("コピーできませんでした。");
    }
  }, []);

  // ADR-100 Decision 12: the history's 現在 follows what is done in this tab
  // (typing, discarding the unsynced change, resolving a conflict). Text that
  // syncing brings from elsewhere does not move it; the check right before a
  // restore catches that instead (ADR-061).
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

  // ADR-070: converting, uploading, and inserting one picked, pasted, or
  // dropped image. The insert position is captured per file and mapped
  // through edits made while its upload runs.
  const getEditorView = useCallback(() => {
    const dom = handleRef.current?.getContentDOM();
    return dom ? EditorView.findFromDOM(dom) : null;
  }, [handleRef]);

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
    // Same origin the RPC client was created with (edit page), which is
    // what its cookie auth relies on.
    const baseUrl = typeof window !== "undefined" ? window.location.origin : "";
    const prepared = new AssetUploader({ baseUrl }).prepare(internal.blob, articleIdRef.current, {
      idempotencyKey: internal.idempotencyKey ?? undefined,
      // A video goes up as MP4 with the hash R2 checks it against (ADR-080);
      // an image keeps the ADR-070 defaults.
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
      // The asset exists now even if the reference cannot be inserted, so the
      // asset panel reloads to show it (ADR-072).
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
          // A 409 keeps the stored asset, so resending the same key and bytes
          // would only be refused again; cancelled uploads above stay retryable.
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
              // Conversion itself cannot be stopped, but a file cancelled
              // while converting is never sent.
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
    // The row exists from enqueue time, so a waiting file is visible and can
    // be cancelled before its conversion even starts.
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
      // Still waiting: drop it from the queue so it is never converted, and
      // say so right away instead of when the loop reaches it.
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
    // Converting a video: cancel the conversion itself, whose rejection the
    // loop reads as cancelled. Converting an image: the loop sees the flag
    // once conversion settles and never sends. Uploading: aborting rejects
    // the send as cancelled.
    internal.cancelConversion?.();
    internal.abort?.();
  };

  const handleRetryImageJob = (jobId: string) => {
    const internal = imageJobInternalsRef.current.get(jobId);
    // A job already queued or being processed ignores retries, so a second
    // click cannot send the same file twice or jump ahead of a job that is
    // already running (ADR-070).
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
      // Switching articles remounts the editor under a new key, so anything
      // still queued here must stop instead of uploading under the old id.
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

    // Losing the stored progress only costs re-choosing after reopening.
    void savePendingConflict(articleId, next).catch(() => {});
  };

  // The resolution becomes an ordinary unsynced edit on top of the remote the
  // hunks came from, so a 409 on this save merges again instead of losing it.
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
    // Resolving here is input made in this tab, unlike a restored-derived
    // merge adopted through the reconcile path, which must not claim.
    if (unsynced) {
      editedLocallyRef.current = true;
    }

    // Saving against the hunks' remote would only answer 409, and with
    // nothing to save the editor would stay on the older remote.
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
      // The record survived, so the text must too: keep the editor, its
      // unsynced state and the other tabs' view of it exactly as they were,
      // and put the pending edit back so a later flush can retry the save.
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
    // The discarded text is gone from this device, so a failed-save warning
    // no longer applies (the failed-delete case returned above).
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
          // A network failure is a failed save too: the recreated draft
          // exists, but the edits never reached it.
          editsLeftUnsynced = true;
        }
        if (editsLeftUnsynced) {
          // The new draft already holds the slug, so recreating again would
          // fail. The edits move to it as unsynced changes that auto-save
          // retries there — on an HTTP error and on a thrown one alike.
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
            // Edits made while sending or recording may be missing from the
            // record, so they keep the warning.
            clearSaveProblem();
            setLocalSavePending(false);
          }
        }
      }

      pendingEdit.current = null;
      clearLocalTimers();
      clearRemoteTimers();
      // Recreating under the same id shares the record that may now hold the
      // edits a failed save could not deliver.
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
        // Never report "synced" over edits GitHub does not hold: stay
        // unsynced under the recreated draft and let auto-save retry there.
        // (scheduleRemoteSave still waits for the missing guard to lift,
        // which the recreated callback's fresh load does.) The old id's
        // record is gone, so its badge clears when the draft moved.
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
      // Edits that never reached GitHub would not be in the history ref, so they go first (ADR-061).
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
          // Polling brings the main text or the missing-article notice.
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
      // The local record is gone, so a failed-save warning no longer applies.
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

    // The API copies the text on GitHub, so what is on screen goes there first (ADR-063).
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

  // Publishing and deleting close the draft lifecycle into a history ref, so
  // unsynced edits go to GitHub first or they would miss that history (ADR-061, ADR-082).
  // Resolves to why `action` was aborted, or `null` when the remote now holds the screen text.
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

  const handlePublishConfirmed = async (): Promise<PublishOutcome> => {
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
        json: { id: articleId, revision: preparedRevision },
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

    // Syncing goes on while the history is open, so the diff on screen may be
    // older than the text a restore would replace (ADR-061).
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
      // Edits that never reached GitHub would not be in the history, so they go first (ADR-061).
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

      // The restore only succeeds on top of `replaced`, so a remote that arrived
      // meanwhile is the restored text or something newer, and must stay.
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
      // Back to the body where the reference landed. On the phone sheet the
      // close above is handled by the sheet-close effect, which runs after
      // the dialog is actually closed and focusable again, so focusing here
      // as well would only duplicate it.
      focusEditor();
    }
    return inserted;
  };

  // A completed upload whose reference could not be inserted at paste time
  // (editor closed, or the caret was inside code) is already stored, so the
  // status row re-offers it here at the current caret through the same
  // insertion path the asset panel uses.
  const handleInsertUploadedAsset = (jobId: string) => {
    const job = imageJobs.find((item) => item.id === jobId);
    if (!job?.assetKey) {
      return;
    }
    if (handleInsertAsset(job.assetKey)) {
      updateImageJob(jobId, { inserted: true, message: null });
    }
  };

  // The heading the confirmation dialogs name (PR #91): the same reading the
  // duplicate dialog uses, so an untitled article falls back to its ID there.
  const readCurrentArticleTitle = (): string => {
    const read = readFrontmatter(latestContent.current.frontmatterRaw);
    return read.ok && typeof read.fields.title === "string" ? read.fields.title : "";
  };

  // ADR-075 formatting on an explicit save (CJK spacing and U+200B removal):
  // it runs as its own history event, so one undo reverts the whole format.
  // Autosave and the pre-action saves call saveToRemoteRef directly and keep
  // their text unformatted.
  const formatBodyOnSave = () => {
    const view = getEditorView();

    // The editor document holds the body only; frontmatter is kept apart (ADR-053).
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

  // The 保存 button and the phone status button commit to GitHub at once.
  const handleManualSave = async () => {
    if (otherTabEditingRef.current) {
      return;
    }

    formatBodyOnSave();
    await saveToRemoteRef.current(true);
  };

  // ADR-098: Ctrl+S/Cmd+S is pressed out of habit, so it formats and keeps
  // the text on this device only; GitHub gets it from the idle autosave
  // instead of one commit per keystroke.
  saveShortcutRef.current = () => {
    if (otherTabEditingRef.current) {
      return;
    }

    formatBodyOnSave();
    flushRef.current();
  };

  if (!resumed) {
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

  // ADR-086 / ux-states-errors: the status distinguishes not-yet-on-this-device
  // from on-this-device-waiting-for-GitHub, and stamps the last GitHub save.
  // Below lg the badge shares one row with 保存・その他・記事情報 (ADR-087),
  // so each state carries a short form; one cascade keeps the two in step.
  // The dot colour follows the same cascade as the words (ADR-088): the text
  // stays the source of truth, the dot only makes the state findable at a glance.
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

  // First field blocking the save, for the status row's link into the panel.
  const firstFrontmatterIssueField =
    checkDraftFrontmatter(articleType, frontmatterRaw, remoteFrontmatterRaw, isPublishedOnMain)[0]
      ?.field ?? null;
  // On desktop the dangerous actions stay inline; on a narrow screen they
  // collapse into the その他 menu (ADR-086 Decision 6).
  const dangerousMenuExpanded = !sidePane.isOverlay || dangerousOpen;

  // ADR-090 Decisions 1-3: on a phone the page header's single row hosts the
  // save status and the "…" menu through the slots edit.tsx provides, and
  // the editor's own top row is not rendered there at all.
  // Without both slots the editor keeps its own row, so nothing goes missing.
  // ADR-100 extends this to every width: the editor's own row is the
  // fallback for an editor rendered without the page around it.
  const inPageHeader = headerSlots;
  // The status doubles as the save button only while an unsynced change can
  // actually be pushed; saveDisabled already covers 保存中 (ADR-090 Decision 2).
  const statusActsAsSave = hasUnsyncedChange && Boolean(client) && !saveDisabled;

  const handleDangerousToggle = (event: FormEvent<HTMLDetailsElement>) => {
    if (menuControlled) {
      setDangerousOpen(event.currentTarget.open);
    }
  };
  const handleDangerousKeyDown = (event: ReactKeyboardEvent<HTMLDetailsElement>) => {
    if (event.key !== "Escape" || !menuControlled) {
      return;
    }
    // An open dialog handles its own Esc, and closing it closes the menu.
    if (dangerousMenuRef.current?.querySelector("dialog[open]")) {
      return;
    }
    setDangerousOpen(false);
    dangerousSummaryRef.current?.focus();
  };
  const handleDangerousMenuClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!menuControlled || !(event.target as Element).closest?.("button")) {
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
  // Only the words are keyed, so new ones blur in while the dot stays mounted
  // and recolors. The short form stays aria-hidden, so each change is
  // announced once.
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

  // ADR-100: the status is a quiet line of text in the page header at every
  // width, with no box around it; it turns into the save button (a soft
  // tint and an arrow) only while there is something to push (ADR-090
  // Decision 2).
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

  // On a desktop with the page header, 公開 and 記事情報 sit in that row as
  // quiet text buttons, and only the rarer actions stay behind "…" (ADR-100).
  const inHeaderRow = inPageHeader && !sidePane.isOverlay;

  const duplicateAction =
    client && articleType !== "page" && !effectiveMissing ? (
      <span className={inPageHeader ? MENU_ITEM_CLASS : "contents lg:flex lg:order-7"}>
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
          : inPageHeader
            ? MENU_ITEM_CLASS
            : "contents lg:flex lg:order-8"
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
      <span
        className={
          inPageHeader
            ? `${MENU_ITEM_CLASS} [&>button]:text-destructive`
            : "contents lg:flex lg:order-9 [&>button]:text-destructive"
        }
      >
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
      <span
        className={
          inPageHeader
            ? `${MENU_ITEM_CLASS} [&>button]:text-destructive`
            : "contents lg:flex lg:order-10 [&>button]:text-destructive"
        }
      >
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
      variant={inPageHeader ? "ghost" : "outline"}
      className={
        inPageHeader
          ? "w-full justify-start font-normal text-destructive"
          : "lg:order-11 text-destructive"
      }
      disabled={discarding || discarded || saveDisabled}
      onClick={() => void handleDiscardDraft()}
    >
      下書きを破棄
    </Button>
  ) : null;
  const articleInfoAction = (
    <Button
      size="sm"
      variant={inPageHeader ? "ghost" : "outline"}
      className={
        inHeaderRow
          ? `h-9 rounded-full px-3 font-normal ${sidePane.open ? "bg-accent text-accent-foreground" : "text-muted-foreground"}`
          : inPageHeader
            ? "w-full justify-start font-normal"
            : "ml-auto lg:order-13"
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

  // The details element is the positioning context (the page header is not
  // relative), so the menu box hangs from its right edge, under the header.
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
      // ADR-086 Decision 3: links inside the editor (backlinks, the missing
      // article banner) are in-app navigation too, so they get the same leave
      // confirmation while the device save is failing. The page-level handler
      // in edit.tsx covers the article list; the shared confirmed flag keeps
      // the two from asking twice.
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
      {/* ADR-090: on a phone the status and menu live in the page header's
          single row, portalled into the slots edit.tsx owns. */}
      {inPageHeader && statusSlot && createPortal(phoneStatus, statusSlot)}
      {inPageHeader && menuSlot && createPortal(phoneMenu, menuSlot)}
      {/* Below lg this is one row — status, count, 保存, その他, 記事情報 —
          with situational notices in the row below it when any appear
          (ADR-087). At lg the inner rows become contents of this one flex
          row again, in the original order (the lg:order numbers below), so
          the desktop bar is unchanged (ADR-086 Decision 6). On a phone with
          header slots the first row is gone (the portals above replace it)
          and only the situational notices remain, directly above the body. */}
      {/* ADR-100: with the page header in charge of the status and the menu,
          what is left here is a quiet strip of situational notices above the
          body, at every width, taking no height when nothing needs saying. */}
      <div
        className={
          inPageHeader
            ? "quiet-notices relative text-xs empty:hidden"
            : "relative border-b border-border text-xs lg:flex lg:flex-wrap lg:items-center lg:gap-2 lg:px-4 lg:py-2"
        }
      >
        {!inPageHeader && (
          <div className="flex flex-nowrap items-center gap-2 px-4 py-2 lg:contents">
            {/* The short form is aria-hidden below lg so the live region
                announces the long form (sr-only) once, not both. */}
            <Badge
              variant="outline"
              className="inline-flex min-w-0 items-center gap-1.5 bg-card font-medium text-foreground lg:order-1"
              role="status"
              aria-live="polite"
            >
              {renderSyncStatusContent()}
            </Badge>
            {/* Phone keeps the bottom edge for the keyboard toolbar (ADR-043), so the count sits here. */}
            <span className="min-w-0 truncate text-xs tabular-nums text-muted-foreground lg:hidden lg:order-12">
              <DocumentCountShort count={count} />
            </span>
            {client && (
              <Button
                size="sm"
                variant="default"
                className="lg:order-2"
                disabled={saveDisabled}
                onClick={() => void handleManualSave()}
              >
                保存
              </Button>
            )}
            {client && (
              <ImageUploadButton
                ariaLabel="画像をアップロード"
                variant="outline"
                size="sm"
                className="hidden min-w-11 lg:inline-flex lg:order-5"
                onImagesSelected={(files) => enqueueImageFilesRef.current(files)}
              >
                <ImagePlus className="h-4 w-4" />
                <span className="sr-only sm:not-sr-only">画像</span>
              </ImageUploadButton>
            )}
            {client && (
              <ImageUploadButton
                ariaLabel="動画をアップロード"
                accept={VIDEO_FILE_ACCEPT}
                variant="outline"
                size="sm"
                className="hidden min-w-11 lg:inline-flex lg:order-6"
                onImagesSelected={(files) => enqueueImageFilesRef.current(files)}
              >
                <Video className="h-4 w-4" />
                <span className="sr-only sm:not-sr-only">動画</span>
              </ImageUploadButton>
            )}
            {client && !effectiveMissing && (
              <details
                ref={dangerousMenuRef}
                className="lg:order-8"
                open={dangerousMenuExpanded}
                onToggle={handleDangerousToggle}
                onKeyDown={handleDangerousKeyDown}
              >
                <summary
                  ref={dangerousSummaryRef}
                  className="inline-flex h-8 cursor-pointer list-none items-center justify-center rounded-md border border-border bg-background px-3 font-medium hover:bg-accent lg:hidden [&::-webkit-details-marker]:hidden"
                >
                  その他
                </summary>
                {/* Anchored to the header block, not the summary, so the menu
                    keeps the full width on a narrow screen wherever the
                    summary ended up after wrapping. At lg this div and the
                    spans inside it are real flex boxes, not contents: Chromium
                    does not apply gap between boxes reached through
                    display:contents wrappers, so the group would touch. */}
                <div
                  className="absolute inset-x-4 top-full z-30 mt-1 flex flex-col items-stretch gap-2 rounded-md border border-border bg-popover p-2 shadow-lg lg:static lg:mt-0 lg:flex-row lg:items-center lg:gap-2 lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0 lg:shadow-none"
                  onClickCapture={handleDangerousMenuClickCapture}
                >
                  {duplicateAction}
                  {publishAction}
                  {unpublishAction}
                  {deleteAction}
                  {discardAction}
                </div>
              </details>
            )}
            {articleInfoAction}
          </div>
        )}
        {/* Situational notices only: empty below lg so this row takes no
            height when nothing needs saying (ADR-087). */}
        <div
          className={
            inPageHeader
              ? "mx-auto flex w-full max-w-[var(--atomic-editor-measure)] flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2 empty:hidden lg:px-8"
              : "flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 px-4 pb-2 empty:hidden lg:contents"
          }
        >
          {discardError && (
            <span role="alert" className="text-destructive lg:order-11">
              {discardError}
            </span>
          )}
          {storageProblem === "load" && (
            <span role="alert" className="text-destructive lg:order-14">
              端末の保存領域を読み込めません。リモートの内容を表示しています。
            </span>
          )}
          {storageProblem === "save" && (
            <span role="alert" className="text-destructive lg:order-15">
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
            <span role="status" className="text-muted-foreground lg:order-16">
              別タブでも同じ記事を開いています。
            </span>
          )}
          {syncBlock?.kind === "conflict" && !conflict && (
            <span role="alert" className="text-destructive lg:order-17">
              リモートが更新されています。最新の内容を取得でき次第、端末内の内容と統合します（自動保存を停止中）。
            </span>
          )}
          {(syncBlock?.kind === "auth" || syncPausedReason === "auth") && (
            <span role="alert" className="text-destructive lg:order-18">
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
            <span role="alert" className="text-destructive lg:order-19">
              GitHub に一時的に接続できません。しばらくして自動再試行します。
            </span>
          )}
          {syncBlock?.kind === "invalid-frontmatter" && (
            <span role="alert" className="text-destructive lg:order-20">
              Frontmatter に不備があるため GitHub への自動保存を一時停止しています。
              <ApiErrorText parts={syncBlock.parts} />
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
            </span>
          )}
          {syncBlock?.kind === "fatal" && (
            <span role="alert" className="text-destructive lg:order-21">
              同期を停止しました。
              <ApiErrorText parts={syncBlock.parts} />
            </span>
          )}
        </div>
        {effectiveMissing && (
          <div
            className={
              inPageHeader
                ? "mx-auto w-full max-w-[var(--atomic-editor-measure)] px-5 py-2 lg:px-8"
                : "w-full px-4 py-2 lg:order-22 lg:p-0"
            }
          >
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

      {/* ADR-086 Decision 2: the reason this tab cannot edit, directly above the body. */}
      {otherTabEditing && (
        <div
          role="alert"
          className="notice-enter border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm font-medium text-destructive"
        >
          別タブで同じ記事を編集中のため、このタブでは編集できません。編集するには、もう一方のタブを閉じるか、編集中扱いが解除されるのを待ってください。
          {/* ADR-086 Decision 2 (review amendment): input typed before this tab
              yielded has not reached IndexedDB, so it stays visible here with a
              copy-out instead of being silently dropped. */}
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

      {/* Hidden rather than unmounted so the editor keeps its state and receives the resolution. */}
      {/* inert while discarding: text typed now would be cleared without reaching the history ref. */}
      {/* inert while restoring: typing would race the text being replaced (ADR-061). */}
      {/* inert while another tab edits: frontmatter and the side panes accept no input either (ADR-086 Decision 2). */}
      <div
        className="flex min-h-0 flex-1"
        hidden={conflict !== null}
        inert={discarding || discarded || restoring || otherTabEditing}
      >
        {/* The editing group is scoped to this cell — the body and the toolbar
            inside it — so focus in the header row or the side sheet does not
            reveal the phone toolbar (ADR-090 Decision 5). Clipped so the body
            never slides over the side pane while it opens. */}
        <div className="group/editing flex min-h-0 min-w-0 flex-1 flex-col overflow-x-clip">
          {/* The FLIP target for docked pane toggles (responsive-pane.tsx):
              title and body together, never the header or toolbar. */}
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

        {/* A sheet on narrower screens so the body keeps the full width while typing (ADR-043). */}
        <ResponsivePane
          pane={sidePane}
          side="bottom"
          label="記事情報"
          className="w-80 overflow-y-auto border-l border-border/60 bg-card/40"
        >
          <div
            // Stays reachable while a long outline or Frontmatter scrolls beneath it;
            // no vertical padding so the tab band lands on the bottom border.
            className="sticky top-0 z-10 flex items-end border-b border-border/60 bg-card px-2"
          >
            {/* Fades the right edge so tabs cut off there signal that more tabs lie off-screen. */}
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
            {/* Tapping above the sheet closes it too, but nothing on screen says so. */}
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
                // On a phone the sheet covers the body, so it gets out of the way of the jump.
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
          {/* Mounted on demand: its list is fetched when the tab is opened. */}
          {client && sideTab === "history" && (
            <div className="tab-panel">
              <HistoryView
                key={historyKey}
                client={client}
                articleId={articleId}
                currentText={historyText}
                publishedFrontmatterRaw={isPublishedOnMain ? frontmatterRaw : null}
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

      {/* ADR-100: the count stays on desktop, but as faint text with no rule above it. */}
      <div className="quiet-chrome hidden justify-end px-6 py-2 text-xs text-muted-foreground lg:flex">
        <DocumentCountLong count={count} />
      </div>
    </div>
  );
}
