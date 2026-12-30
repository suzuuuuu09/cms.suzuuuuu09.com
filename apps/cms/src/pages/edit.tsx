import { type CmsRpcClient, createCmsRpcClient } from "@cms/api-contract/client";
import {
  type ArticleDocument,
  type ArticleListItem,
  type ArticleStatus,
  type ArticleSummary,
  type ArticleSyncState,
  type ArticleType,
  type PublishResult,
  type SettingsDocument,
  type UnpublishResult,
  readFrontmatter,
  validateArticleId,
} from "@cms/api-contract/schemas";
import type { AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import { Eye, Menu, Pencil, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArticleEditor,
  confirmLeaveWhenStorageSaveFailed,
  markStorageLeaveConfirmed,
  shouldAskBeforeStorageLeave,
  type SyncTimings,
} from "@/components/article-editor";
import { ArticlePreview, type PreviewHtmlRenderer } from "@/components/article-preview";
import { ArticleList } from "@/components/article-list";
import { HistoryView } from "@/components/history-view";
import { NewArticleDialog } from "@/components/new-article-dialog";
import { ResponsivePane, usePane } from "@/components/responsive-pane";
import { SettingsDialog } from "@/components/settings-dialog";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { IconSwap } from "@/components/ui/icon-swap";
import { ACTION_LINK_CLASS } from "@/components/ui/styles";
import { ApiErrorText } from "@/components/api-error-text";
import {
  describeApiError,
  describeThrownError,
  describeThrownErrorParts,
  formatApiErrorDisplay,
  type ApiErrorDisplayParts,
} from "@/lib/api-error-display";
import { listAllArticles } from "@/lib/list-all-articles";
import { requestRestore } from "@/lib/restore-version";
import { useQuietChrome } from "@/lib/use-quiet-chrome";
import {
  ApiResponseError,
  BACKOFF_INITIAL_MS,
  BACKOFF_MAX_MS,
  classifySyncError,
  computeRetryDelayMs,
  diffSyncState,
  POLL_INTERVAL_MS,
  type ParsedApiError,
  parseApiErrorResponse,
} from "@/lib/sync-polling";
import {
  listUnsyncedArticleIds,
  loadUnsyncedChange,
  type RemoteArticle,
} from "@/lib/unsynced-changes";

type OpenArticle =
  | { status: "none" }
  | { status: "loading" }
  | { status: "missing"; id: string; message: string }
  | { status: "error"; parts: ApiErrorDisplayParts }
  | {
      status: "ready";
      id: string;
      type: ArticleType;
      title: string;
      remote: RemoteArticle;
      remoteMissing: boolean;
      hasDraft: boolean;
      articleStatus: ArticleStatus;
      onMain: boolean;
      isPublishedOnMain: boolean;
    };

type PollNotice =
  | { kind: "auth"; message: string }
  | { kind: "unavailable"; message: string }
  | { kind: "fatal"; parts: ApiErrorDisplayParts };

// Synced settings drive image conversion (ADR-073). Until they load — or if
// loading fails — the editor falls back to the schema defaults, while the
// settings dialog itself refuses to save over unread settings.
type SyncedSettingsState =
  | { status: "loading" }
  | { status: "ready"; document: SettingsDocument }
  | { status: "error"; message: string };

export interface EditPageProps {
  client?: CmsRpcClient;
  initialArticleId?: string | null;
  pollIntervalMs?: number;
  syncTimings?: Partial<SyncTimings>;
  /** Test seam: defaults to the shared preview renderer (ADR-074). */
  renderPreviewHtml?: PreviewHtmlRenderer;
}

function readArticleIdFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get("id");
}

function openArticlePage(articleId: string) {
  window.location.href = `/edit?id=${encodeURIComponent(articleId)}`;
}

// Keeps the body: a just-saved article must stay findable by its text (ADR-109).
function toListItem(doc: ArticleDocument): ArticleListItem {
  const { frontmatterRaw: _frontmatterRaw, ref: _ref, ...item } = doc;
  return item;
}

function upsertListItem(articles: ArticleListItem[], saved: ArticleListItem): ArticleListItem[] {
  const index = articles.findIndex((item) => item.id === saved.id);
  if (index === -1) {
    return [saved, ...articles];
  }
  const next = [...articles];
  next[index] = saved;
  return next;
}

export default function EditPage({
  client: injectedClient,
  initialArticleId,
  pollIntervalMs = POLL_INTERVAL_MS,
  syncTimings,
  renderPreviewHtml,
}: EditPageProps) {
  const backoffInitialMs = syncTimings?.backoffInitialMs ?? BACKOFF_INITIAL_MS;
  const backoffMaxMs = syncTimings?.backoffMaxMs ?? BACKOFF_MAX_MS;

  const [articles, setArticles] = useState<ArticleListItem[]>([]);
  // True only until the first list answer arrives, so "no articles yet" is
  // not shown as an empty list; later refetches keep the list on screen.
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<ApiErrorDisplayParts | null>(null);
  const [unsyncedIds, setUnsyncedIds] = useState<Set<string>>(new Set());
  const [activeArticleId, setActiveArticleId] = useState<string | null>(null);
  const [openArticle, setOpenArticle] = useState<OpenArticle>({ status: "none" });
  const [backlinks, setBacklinks] = useState<{
    articles: ArticleSummary[] | null;
    failed: boolean;
  }>({ articles: null, failed: false });
  const [pollNotice, setPollNotice] = useState<PollNotice | null>(null);
  const [syncedSettings, setSyncedSettings] = useState<SyncedSettingsState>({ status: "loading" });
  const navPane = usePane("cms.pane.nav");
  const pageRootRef = useRef<HTMLDivElement>(null);
  useQuietChrome(pageRootRef);
  // Phone header hosts for the editor's save status and its "…" menu
  // (ADR-090 Decision 1): callback-ref state, because the editor portals
  // into elements this page owns and null only until the header mounts.
  const [statusSlot, setStatusSlot] = useState<HTMLElement | null>(null);
  const [menuSlot, setMenuSlot] = useState<HTMLElement | null>(null);
  // The preview renders the body captured when it opens (ADR-074); the
  // editor behind it stays mounted so its undo history and caret survive.
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewMarkdown, setPreviewMarkdown] = useState("");
  const previewRegionRef = useRef<HTMLDivElement>(null);
  const wasPreviewOpenRef = useRef(false);
  const editorHandleRef = useRef<AtomicCodeMirrorEditorHandle | null>(null);
  // True only once the editor shows the resumed body. Before that there is
  // no handle to read, and the remote body would miss unsynced edits.
  const [editorReady, setEditorReady] = useState(false);
  const handleEditorReadyChange = useCallback((ready: boolean) => {
    setEditorReady(ready);
  }, []);

  // The editor asks for this before opening its sheet from the header portals
  // while the preview hides it (#108); the editor itself stays mounted.
  const handleRevealEditor = useCallback(() => {
    setPreviewOpen(false);
  }, []);

  const previewOpenerRef = useRef<Element | null>(null);

  // Opening the preview hides the editor, which would drop focus on the
  // body; closing it returns focus to the button that opened it instead of
  // leaving it on the hidden view. (Focusing the just-unhidden editor here
  // lands inside the update that unhiding started.) Switching articles
  // resets previewOpen while the new editor is not ready yet, so that path
  // must not steal focus.
  useEffect(() => {
    const wasOpen = wasPreviewOpenRef.current;
    wasPreviewOpenRef.current = previewOpen;
    if (previewOpen && !wasOpen) {
      previewOpenerRef.current = document.activeElement;
      previewRegionRef.current?.focus({ preventScroll: true });
    } else if (!previewOpen && wasOpen && editorReady) {
      const opener = previewOpenerRef.current;
      if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) {
        opener.focus();
      } else {
        // The toggle was clicked without taking focus (a touch tap), so
        // fall back to the toggle itself: it is the header's only pressed-state button.
        document.querySelector<HTMLElement>("header button[aria-pressed]")?.focus();
      }
    }
  }, [previewOpen, editorReady]);

  // Created after mount, not during render: the page is server-rendered, and a
  // client-only value in the first render would not match the server HTML.
  const [client, setClient] = useState<CmsRpcClient | null>(null);

  const openArticleRef = useRef<OpenArticle>(openArticle);
  openArticleRef.current = openArticle;
  const activeArticleIdRef = useRef<string | null>(activeArticleId);
  activeArticleIdRef.current = activeArticleId;
  const knownRevisionRef = useRef<string | null>(null);
  const lastSyncStateRef = useRef<ArticleSyncState | null>(null);
  const skipNextLoadIdRef = useRef<string | null>(null);

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pollStoppedRef = useRef(false);
  const pollFailuresRef = useRef(0);
  const pollNoticeRef = useRef<PollNotice | null>(null);
  const updatePollNotice = useCallback((next: PollNotice | null) => {
    pollNoticeRef.current = next;
    setPollNotice(next);
  }, []);

  useEffect(() => {
    // Wrapped because the Hono client is a callable Proxy: passed directly,
    // React would treat it as a state updater and store its return value.
    setClient(() => injectedClient ?? createCmsRpcClient(window.location.origin));
    setActiveArticleId(initialArticleId !== undefined ? initialArticleId : readArticleIdFromUrl());
  }, [injectedClient, initialArticleId]);

  // Read the synced settings once per client (ADR-073). A failure only means
  // conversion keeps the defaults; the dialog reports and blocks saving itself.
  useEffect(() => {
    if (!client) {
      return;
    }
    let cancelled = false;
    setSyncedSettings({ status: "loading" });
    void client.api.settings
      .$get()
      .then(async (res) => {
        if (cancelled) {
          return;
        }
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(res);
          if (!cancelled) {
            // The dialog may already have applied newer settings; this slow
            // first read must not overwrite them with its older snapshot.
            setSyncedSettings((previous) =>
              previous.status === "ready"
                ? previous
                : {
                    status: "error",
                    message: formatApiErrorDisplay(parsed),
                  },
            );
          }
          return;
        }
        const document = (await res.json()).data;
        if (!cancelled) {
          setSyncedSettings((previous) =>
            previous.status === "ready" ? previous : { status: "ready", document },
          );
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setSyncedSettings((previous) =>
            previous.status === "ready"
              ? previous
              : {
                  status: "error",
                  message: describeThrownError(error),
                },
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client]);

  const handleSettingsChange = useCallback((document: SettingsDocument) => {
    setSyncedSettings({ status: "ready", document });
  }, []);

  const fetchBacklinks = useCallback(async (activeClient: CmsRpcClient, id: string) => {
    try {
      const res = await activeClient.api.articles.backlinks.$get({ query: { id } });
      if (!res.ok) {
        const parsed = await parseApiErrorResponse(res);
        throw new ApiResponseError(parsed, formatApiErrorDisplay(parsed));
      }
      const data = (await res.json()).data;
      if (activeArticleIdRef.current === id) {
        setBacklinks({ articles: data, failed: false });
      }
    } catch {
      if (activeArticleIdRef.current === id) {
        setBacklinks({ articles: null, failed: true });
      }
    }
  }, []);

  const fetchArticleDocument = useCallback(
    async (activeClient: CmsRpcClient, id: string, options: { fromPoll?: boolean } = {}) => {
      const res = await activeClient.api.articles.item.$get({ query: { id } });
      if (activeArticleIdRef.current !== id) {
        return;
      }
      if (!res.ok) {
        const parsed = await parseApiErrorResponse(res);
        if (parsed.status === 404 || parsed.code === "NOT_FOUND") {
          if (openArticleRef.current.status === "ready" && openArticleRef.current.id === id) {
            setOpenArticle({ ...openArticleRef.current, remoteMissing: true });
            return;
          }
          // On initial/direct load, recover any unsynced local copy so the user can recreate or discard.
          const local = await loadUnsyncedChange(id).catch(() => undefined);
          const validated = validateArticleId(id);
          if (local && validated.ok && activeArticleIdRef.current === id) {
            const read = readFrontmatter(local.frontmatterRaw ?? "");
            const title = read.ok && typeof read.fields.title === "string" ? read.fields.title : "";
            const fallbackRemoteBody =
              local.baseBody ?? (local.body === "" && !local.frontmatterRaw ? "\n" : "");
            setOpenArticle({
              status: "ready",
              id,
              type: validated.type,
              title,
              remote: {
                body: fallbackRemoteBody,
                frontmatterRaw: local.baseFrontmatterRaw ?? "",
                revision: local.baseRevision,
              },
              remoteMissing: true,
              hasDraft: false,
              articleStatus: "draft",
              onMain: false,
              isPublishedOnMain: false,
            });
            return;
          }
          setOpenArticle({ status: "missing", id, message: "記事が見つかりません。" });
          return;
        }
        if (options.fromPoll) {
          throw new ApiResponseError(parsed, formatApiErrorDisplay(parsed));
        }
        if (openArticleRef.current.status !== "ready" || openArticleRef.current.id !== id) {
          setOpenArticle({
            status: "error",
            parts: describeApiError(parsed),
          });
        }
        return;
      }

      const doc = (await res.json()).data;
      if (activeArticleIdRef.current !== id) {
        return;
      }
      knownRevisionRef.current = doc.revision;
      setOpenArticle({
        status: "ready",
        id: doc.id,
        type: doc.type,
        title: doc.title,
        remote: { body: doc.body, frontmatterRaw: doc.frontmatterRaw, revision: doc.revision },
        remoteMissing: false,
        hasDraft: doc.hasDraft,
        articleStatus: doc.status,
        onMain: doc.onMain,
        isPublishedOnMain: doc.status !== "draft",
      });
    },
    [],
  );

  useEffect(() => {
    if (!client) {
      return;
    }
    if (activeArticleId && skipNextLoadIdRef.current === activeArticleId) {
      skipNextLoadIdRef.current = null;
      return;
    }

    let cancelled = false;
    pollStoppedRef.current = false;
    pollFailuresRef.current = 0;
    updatePollNotice(null);

    // An empty list alone looks like "no articles", so the reason is shown.
    setListLoading(true);
    void listAllArticles(client)
      .then((items) => {
        if (!cancelled) {
          setListError(null);
          setArticles(items);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setListError(describeThrownErrorParts(error));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setListLoading(false);
        }
      });

    void client.api.articles["sync-state"]
      .$get()
      .then(async (res) => {
        if (res.ok && !cancelled) {
          lastSyncStateRef.current = (await res.json()).data;
        }
      })
      .catch(() => {});

    void listUnsyncedArticleIds()
      .then((ids) => {
        if (!cancelled) {
          setUnsyncedIds(new Set(ids));
        }
      })
      .catch(() => {});

    if (!activeArticleId) {
      knownRevisionRef.current = null;
      setOpenArticle({ status: "none" });
      return () => {
        cancelled = true;
      };
    }

    setOpenArticle({ status: "loading" });
    void fetchArticleDocument(client, activeArticleId).catch((error: unknown) => {
      if (!cancelled && activeArticleIdRef.current === activeArticleId) {
        setOpenArticle({ status: "error", parts: describeThrownErrorParts(error) });
      }
    });

    // Separate from the article itself so a failed lookup never blocks editing.
    void fetchBacklinks(client, activeArticleId);

    return () => {
      cancelled = true;
    };
  }, [activeArticleId, client, fetchArticleDocument, fetchBacklinks, updatePollNotice]);

  useEffect(() => {
    if (!client) {
      return;
    }
    let disposed = false;
    // Owned by this effect run: a request left over from a previous run
    // must not block the polls of this one.
    let pollInFlight = false;

    const clearPollTimer = () => {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = undefined;
    };

    const schedulePoll = (delayMs: number) => {
      clearPollTimer();
      if (disposed || pollStoppedRef.current || document.visibilityState === "hidden") {
        return;
      }
      pollTimerRef.current = setTimeout(() => {
        void runPoll();
      }, delayMs);
    };

    const handlePollFailure = (parsed: ParsedApiError) => {
      const action = classifySyncError(parsed);
      if (action.kind === "auth") {
        pollStoppedRef.current = true;
        updatePollNotice({
          kind: "auth",
          message: "認証が切れています。再ログインしてください。",
        });
        return;
      }
      if (action.kind === "fatal") {
        pollStoppedRef.current = true;
        updatePollNotice({ kind: "fatal", parts: action.parts });
        return;
      }

      pollFailuresRef.current += 1;
      updatePollNotice({
        kind: "unavailable",
        message: "同期状態を確認できません。しばらくして自動再試行します。",
      });
      schedulePoll(
        computeRetryDelayMs(
          pollFailuresRef.current,
          action.kind === "unavailable" ? action.retryAfterSeconds : undefined,
          backoffInitialMs,
          backoffMaxMs,
        ),
      );
    };

    const runPoll = async () => {
      if (
        disposed ||
        pollInFlight ||
        pollStoppedRef.current ||
        document.visibilityState === "hidden"
      ) {
        return;
      }
      clearPollTimer();
      pollInFlight = true;

      try {
        const res = await client.api.articles["sync-state"].$get();
        if (disposed || pollStoppedRef.current) {
          return;
        }
        if (!res.ok) {
          handlePollFailure(await parseApiErrorResponse(res));
          return;
        }

        const nextState = (await res.json()).data;
        const prevState = lastSyncStateRef.current;
        const openId = activeArticleIdRef.current;
        // Its own request may still answer with older text than a refetch
        // here, so a missing baseline waits until the article has loaded.
        if (!prevState && openArticleRef.current.status === "loading") {
          schedulePoll(pollIntervalMs);
          return;
        }
        // Without a baseline (the request on opening failed) anything may have
        // changed since the article was loaded, so it is checked like a change.
        const diff = prevState
          ? diffSyncState(prevState, nextState, openId)
          : { changed: true, mainChanged: false, openDraftChanged: true, anyDraftChanged: true };
        if (diff.changed) {
          const nextArticles = await listAllArticles(client);
          if (disposed) {
            return;
          }
          setListError(null);
          setArticles(nextArticles);

          if (openId !== null) {
            const nextDraftRev = nextState.drafts[openId];
            if (diff.openDraftChanged) {
              if (nextDraftRev === undefined || nextDraftRev !== knownRevisionRef.current) {
                await fetchArticleDocument(client, openId, { fromPoll: true });
              }
            } else if (diff.mainChanged) {
              const summary = nextArticles.find((item) => item.id === openId);
              if (!summary) {
                if (openArticleRef.current.status === "ready") {
                  setOpenArticle({ ...openArticleRef.current, remoteMissing: true });
                }
              } else if (summary.revision !== knownRevisionRef.current) {
                await fetchArticleDocument(client, openId, { fromPoll: true });
              }
            }
          }
        }

        // Advance baseline only after selective refetches succeed so transient errors are retried.
        lastSyncStateRef.current = nextState;
        pollFailuresRef.current = 0;
        if (pollNoticeRef.current?.kind === "unavailable") {
          updatePollNotice(null);
        }
        schedulePoll(pollIntervalMs);
      } catch (error) {
        if (!disposed && !pollStoppedRef.current) {
          const parsed =
            error instanceof ApiResponseError
              ? error.parsed
              : { status: 503, code: "UPSTREAM_UNAVAILABLE" as const };
          handlePollFailure(parsed);
        }
      } finally {
        pollInFlight = false;
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        clearPollTimer();
      } else if (!pollStoppedRef.current) {
        pollFailuresRef.current = 0;
        void runPoll();
      }
    };

    const onOnline = () => {
      if (!pollStoppedRef.current && pollNoticeRef.current?.kind === "unavailable") {
        pollFailuresRef.current = 0;
        void runPoll();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    schedulePoll(pollIntervalMs);

    return () => {
      disposed = true;
      clearPollTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
    };
  }, [
    backoffInitialMs,
    backoffMaxMs,
    client,
    fetchArticleDocument,
    pollIntervalMs,
    updatePollNotice,
  ]);

  // ADR-086 Decision 3: while the open article's device save is failing, the
  // editor reports it here so page-level navigation (the article list, which
  // navigates by full-page links) can ask before leaving.
  const storageSaveProblemRef = useRef(false);
  const handleStorageSaveProblemChange = useCallback((hasStorageSaveProblem: boolean) => {
    storageSaveProblemRef.current = hasStorageSaveProblem;
  }, []);

  const leaveForArticle = useCallback((articleId: string) => {
    if (!confirmLeaveWhenStorageSaveFailed(storageSaveProblemRef.current)) {
      return;
    }
    openArticlePage(articleId);
  }, []);

  // Deleting and discarding are already confirmed operations whose local
  // record is gone by the time they navigate, so no second question is asked.
  const leaveForEditList = useCallback(() => {
    markStorageLeaveConfirmed();
    window.location.href = "/edit";
  }, []);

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

  const applySyncedDocument = useCallback((doc: ArticleDocument, forceReady = false) => {
    knownRevisionRef.current = doc.revision;
    if (lastSyncStateRef.current && doc.hasDraft) {
      lastSyncStateRef.current = {
        ...lastSyncStateRef.current,
        drafts: { ...lastSyncStateRef.current.drafts, [doc.id]: doc.revision },
      };
    }
    setArticles((previous) => upsertListItem(previous, toListItem(doc)));
    setOpenArticle((previous) => {
      if (!forceReady && (previous.status !== "ready" || previous.id !== doc.id)) {
        return previous;
      }
      return {
        status: "ready",
        id: doc.id,
        type: doc.type,
        title: doc.title,
        remote: { body: doc.body, frontmatterRaw: doc.frontmatterRaw, revision: doc.revision },
        remoteMissing: false,
        hasDraft: doc.hasDraft,
        articleStatus: doc.status,
        onMain: doc.onMain,
        isPublishedOnMain: doc.status !== "draft",
      };
    });
  }, []);

  const handleRemoteSynced = useCallback(
    (doc: ArticleDocument) => {
      applySyncedDocument(doc);
    },
    [applySyncedDocument],
  );

  const handleArticleRecreated = useCallback(
    (doc: ArticleDocument) => {
      applySyncedDocument(doc, true);
      if (doc.id !== activeArticleIdRef.current) {
        skipNextLoadIdRef.current = doc.id;
        setActiveArticleId(doc.id);
        const params = new URLSearchParams(window.location.search);
        params.set("id", doc.id);
        window.history.replaceState(
          window.history.state,
          "",
          `${window.location.pathname}?${params}`,
        );
        if (client) {
          void fetchBacklinks(client, doc.id);
        }
      }
    },
    [applySyncedDocument, client, fetchBacklinks],
  );

  const refreshArticleList = useCallback(async () => {
    if (!client) {
      return;
    }
    try {
      const items = await listAllArticles(client);
      setListError(null);
      setArticles(items);
    } catch (error: unknown) {
      setListError(describeThrownErrorParts(error));
    }
  }, [client]);

  // Publishing and unpublishing change main, so the list and the open article
  // are refetched rather than waiting for the next poll (ADR-082).
  const handleArticlePublished = useCallback(
    (result: PublishResult) => {
      void refreshArticleList();
      if (client) {
        void fetchArticleDocument(client, result.id).catch(() => {});
      }
    },
    [client, fetchArticleDocument, refreshArticleList],
  );

  const handleArticleUnpublished = useCallback(
    (result: UnpublishResult) => {
      void refreshArticleList();
      if (client) {
        void fetchArticleDocument(client, result.id).catch(() => {});
      }
    },
    [client, fetchArticleDocument, refreshArticleList],
  );

  const handleArticleDeleted = useCallback(() => {
    leaveForEditList();
  }, [leaveForEditList]);

  const handleStopPolling = useCallback(
    (notice: PollNotice) => {
      pollStoppedRef.current = true;
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = undefined;
      updatePollNotice(notice);
    },
    [updatePollNotice],
  );

  const loadRemovedArticles = useCallback(
    () => (client ? listAllArticles(client, { removed: true }) : Promise.resolve([])),
    [client],
  );

  useEffect(() => {
    setPreviewOpen(false);
    setEditorReady(false);
  }, [activeArticleId]);

  const togglePreview = useCallback(() => {
    if (previewOpen) {
      setPreviewOpen(false);
      return;
    }
    // The editor's body is frontmatter-free by construction (ADR-053), so
    // what it holds now is exactly what the preview renders, once. The
    // button stays disabled until the resumed body is editable, and there
    // is deliberately no remote-body fallback: it would drop unsynced edits.
    const handle = editorHandleRef.current;
    if (!handle) {
      return;
    }
    setPreviewMarkdown(handle.getMarkdown());
    setPreviewOpen(true);
  }, [previewOpen]);

  const currentId =
    openArticle.status === "ready" || openArticle.status === "missing" ? openArticle.id : null;
  const syncPausedReason =
    pollNotice?.kind === "auth" || pollNotice?.kind === "fatal" ? pollNotice.kind : null;
  // On a phone with an article open, settings and theme move from the crowded
  // one-row header into the article-list drawer heading (ADR-090 Decision 1);
  // the settings dialog must still exist exactly once, so one element is
  // rendered in one place or the other, never both.
  // ADR-100 extends this to every width: while an article is open the header
  // is one quiet row, and settings and theme live in the article list.
  const articleOpen = openArticle.status === "ready";
  const headerSettingsAndTheme = (
    <>
      {client && <SettingsDialog client={client} onSettingsChange={handleSettingsChange} />}
      <ThemeToggle />
    </>
  );

  return (
    <div
      ref={pageRootRef}
      className="flex h-dvh"
      // ADR-086 Decision 3: article links (the list, and editor links handled
      // again inside ArticleEditor) ask before leaving while the device save
      // is failing. The shared confirmed flag keeps nested handlers from
      // asking twice, and suppresses the beforeunload prompt that would
      // otherwise follow a confirmed full-page navigation.
      onClickCapture={(event) => {
        if (!storageSaveProblemRef.current) {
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
      {/* PC: left pane. Narrower screens: the same list as a drawer over the body (ADR-043). */}
      <ResponsivePane
        pane={navPane}
        side="left"
        label="記事一覧"
        className="w-72 overflow-y-auto border-r border-sidebar-border bg-sidebar text-sidebar-foreground"
        initialFocusSelector='input[type="search"][aria-label="記事を検索"]'
      >
        {/* The pane is an aside or a dialog, so the navigation landmark is kept inside it. */}
        <nav aria-label="記事一覧" className="flex flex-col">
          {/* The New Article button only renders once the client exists, so the
              row reserves the desktop header's 56px height to keep the tab bar
              from jumping and aligned with the right pane's tabs. sticky +
              bg-sidebar stops scrolled rows passing under the fixed toggle.
              lg:pl-15 leaves room for that toggle at the top-left corner. */}
          <div className="sticky top-0 z-10 flex min-h-14 items-center justify-end gap-1 bg-sidebar px-4 py-2.5 pointer-coarse:min-h-15 lg:pl-15">
            {client && <NewArticleDialog client={client} onCreated={leaveForArticle} />}
            {articleOpen && headerSettingsAndTheme}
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
            <div className="flex flex-wrap items-center gap-2 px-4 py-2">
              <p role="alert" className="text-sm text-destructive">
                記事一覧を取得できませんでした。
                <ApiErrorText parts={listError} />
                {/* /__dev/login exists only on the dev server. */}
                {import.meta.env.DEV && (
                  <a className={ACTION_LINK_CLASS} href="/__dev/login">
                    再ログイン
                  </a>
                )}
              </p>
              <Button size="sm" variant="outline" className="h-6" onClick={refreshArticleList}>
                再試行
              </Button>
            </div>
          )}
          <ArticleList
            articles={articles}
            currentId={currentId}
            currentType={openArticle.status === "ready" ? openArticle.type : null}
            unsyncedIds={unsyncedIds}
            loading={listLoading}
            loadRemovedArticles={client ? loadRemovedArticles : undefined}
          />
        </nav>
      </ResponsivePane>

      {/* overflow-x-clip: the pane-toggle slide transforms the body column
          sideways for 260ms; that must never widen the page into a scrollbar. */}
      <main className="flex min-w-0 flex-1 flex-col overflow-x-clip">
        {/* ADR-100: no rule under the header and no fill; while the body is
            being typed into, the row fades away on a desktop and comes back
            on the next pointer move or focus (useQuietChrome). */}
        <header className="quiet-chrome flex items-center gap-1 px-2 py-1 lg:px-4 lg:py-2.5">
          {/* On a desktop the toggle is pinned to the window's top-left corner, so
              opening or closing the list never moves it out from under the
              pointer; it then sits over the list heading's reserved space. */}
          <Button
            variant="ghost"
            size="icon"
            className="rounded-full text-muted-foreground hover:text-foreground lg:fixed lg:top-2.5 lg:left-4 lg:z-30"
            onClick={navPane.toggle}
            aria-expanded={navPane.open}
            aria-label="記事一覧を開閉"
          >
            <Menu className="h-4 w-4" />
          </Button>
          {/* Holds the pinned toggle's place while the list is closed. */}
          {!navPane.open && (
            <span
              aria-hidden="true"
              className="hidden h-9 w-9 shrink-0 pointer-coarse:h-11 lg:block"
            />
          )}
          <span
            className={
              openArticle.status === "ready"
                ? // ADR-090 Decision 1, widened by ADR-100: the title leaves the
                  // header while an article is open, since it heads the body.
                  "hidden min-w-0 flex-1 truncate text-base font-semibold leading-tight text-foreground"
                : "min-w-0 flex-1 truncate text-sm leading-tight text-muted-foreground"
            }
          >
            {openArticle.status === "ready" ? openArticle.title || "（無題）" : "記事を選択"}
          </span>
          <div ref={setStatusSlot} className="contents" />
          {/* Pushes the preview and "…" to the right edge only where the title
              is hidden; the lg:hidden keeps the desktop header unchanged. */}
          {openArticle.status === "ready" && <span className="flex-1" />}
          {openArticle.status === "ready" && (
            <Button
              size="icon"
              variant="ghost"
              // The open state reads as an accent tint on ghost rather than the
              // secondary fill, so it matches the other selected-state cues.
              // Below lg this is the icon-only ghost button of ADR-090
              // Decision 4 (the coarse-pointer rule gives it 44px); the lg
              // sizes restore the labelled sm button the desktop had.
              className={`${previewOpen ? "bg-accent text-accent-foreground " : "text-muted-foreground "}rounded-full pointer-coarse:w-11 lg:w-auto lg:px-3 lg:font-normal`}
              aria-label={previewOpen ? "編集" : "プレビュー"}
              aria-pressed={previewOpen}
              disabled={!editorReady && !previewOpen}
              onClick={togglePreview}
            >
              <IconSwap swapped={previewOpen} className="h-4 w-4">
                <Eye className="h-4 w-4" />
                <Pencil className="h-4 w-4" />
              </IconSwap>
              <span className="sr-only lg:not-sr-only">{previewOpen ? "編集" : "プレビュー"}</span>
            </Button>
          )}
          <div ref={setMenuSlot} className="contents" />
          {!articleOpen && headerSettingsAndTheme}
        </header>

        {/* While an article is open the editor shows the auth notice itself
            (ADR-086 Context), so the page banner would only duplicate it. */}
        {pollNotice && !(pollNotice.kind === "auth" && openArticle.status === "ready") && (
          <div role="alert" className="mx-auto w-full max-w-3xl px-6 py-2 text-sm text-destructive">
            {pollNotice.kind === "fatal" ? (
              <ApiErrorText parts={pollNotice.parts} />
            ) : (
              pollNotice.message
            )}
            {pollNotice.kind === "auth" && (
              <Button
                size="sm"
                variant="outline"
                className="ml-2"
                onClick={() => window.location.reload()}
              >
                再ログインする
              </Button>
            )}
          </div>
        )}

        <div className="min-h-0 flex-1">
          {openArticle.status === "none" && (
            <div className="quiet-enter mx-auto flex max-w-md flex-col items-center gap-4 px-6 pt-[22vh] text-center text-sm leading-relaxed text-muted-foreground">
              <p>記事一覧から記事を選んでください。</p>
              {/* On a phone the list is a closed drawer, so the hint alone leads nowhere. */}
              <Button
                size="sm"
                variant="outline"
                className="rounded-full px-4 font-normal lg:hidden"
                onClick={(event) => navPane.setOpen(true, event.currentTarget)}
              >
                記事一覧を開く
              </Button>
            </div>
          )}
          {openArticle.status === "loading" && (
            <p className="quiet-enter px-6 pt-[22vh] text-center text-sm text-muted-foreground">
              読み込み中…
            </p>
          )}
          {openArticle.status === "missing" && (
            <div className="flex h-full flex-col overflow-y-auto">
              <div
                role="alert"
                className="flex flex-wrap items-center gap-2 p-4 text-sm text-destructive"
              >
                <span>{openArticle.message}</span>
                <a className={ACTION_LINK_CLASS} href="/edit">
                  記事一覧へ戻る
                </a>
                <Button
                  variant="outline"
                  size="sm"
                  className="text-foreground"
                  onClick={(event) => navPane.setOpen(true, event.currentTarget)}
                >
                  記事一覧を開く
                </Button>
              </div>
              {/* A discarded or deleted article lives on only in its history (ADR-061). */}
              {client && <h2 className="px-4 text-base font-semibold">変更履歴</h2>}
              {client && (
                <HistoryView
                  client={client}
                  articleId={openArticle.id}
                  currentText={null}
                  onRestore={async (version) => {
                    const result = await requestRestore(client, version, null);
                    if (result.kind === "moved") {
                      return "同じ記事IDの記事がすでにあります。再読み込みして記事を開き、変更履歴で差分を確認してから復元してください。";
                    }
                    if (result.kind === "failed") {
                      return result.message;
                    }
                    // A fresh load also drops the article from the fetched removed list.
                    leaveForArticle(version.id);
                    return null;
                  }}
                />
              )}
            </div>
          )}
          {openArticle.status === "error" && (
            <div className="flex flex-wrap items-center gap-2 p-4">
              <p role="alert" className="text-sm text-destructive">
                <ApiErrorText parts={openArticle.parts} />
              </p>
              {client && activeArticleId && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6"
                  onClick={() => {
                    setOpenArticle({ status: "loading" });
                    void fetchArticleDocument(client, activeArticleId).catch((error: unknown) => {
                      if (activeArticleIdRef.current === activeArticleId) {
                        setOpenArticle({
                          status: "error",
                          parts: describeThrownErrorParts(error),
                        });
                      }
                    });
                  }}
                >
                  再試行
                </Button>
              )}
            </div>
          )}
          {openArticle.status === "ready" && previewOpen && (
            <div ref={previewRegionRef} tabIndex={-1} className="h-full outline-none">
              <ArticlePreview
                markdown={previewMarkdown}
                {...(renderPreviewHtml ? { renderPreviewHtml } : {})}
              />
            </div>
          )}
          {openArticle.status === "ready" && (
            /* Hidden under the preview, not unmounted: undo history and caret survive (ADR-074). */
            <div className={previewOpen ? "hidden h-full" : "h-full"}>
              <ArticleEditor
                key={openArticle.id}
                editorHandleRef={editorHandleRef}
                articleId={openArticle.id}
                articleType={openArticle.type}
                remote={openArticle.remote}
                remoteMissing={openArticle.remoteMissing}
                hasDraft={openArticle.hasDraft}
                articleStatus={openArticle.articleStatus}
                onMain={openArticle.onMain}
                isPublishedOnMain={openArticle.isPublishedOnMain}
                syncPausedReason={syncPausedReason}
                statusSlot={statusSlot}
                menuSlot={menuSlot}
                articles={articles}
                backlinks={backlinks}
                client={client ?? undefined}
                imageSettings={
                  syncedSettings.status === "ready"
                    ? syncedSettings.document.settings.image
                    : undefined
                }
                textlintRules={
                  syncedSettings.status === "ready"
                    ? syncedSettings.document.settings.textlint.rules
                    : undefined
                }
                textlintAllow={
                  syncedSettings.status === "ready"
                    ? syncedSettings.document.settings.textlint.allow
                    : undefined
                }
                videoSettings={
                  syncedSettings.status === "ready"
                    ? syncedSettings.document.settings.video
                    : undefined
                }
                syncTimings={syncTimings}
                onUnsyncedChange={handleUnsyncedChange}
                onStorageSaveProblemChange={handleStorageSaveProblemChange}
                onArticlePublished={handleArticlePublished}
                onArticleUnpublished={handleArticleUnpublished}
                onArticleDeleted={handleArticleDeleted}
                onRemoteSynced={handleRemoteSynced}
                onArticleRecreated={handleArticleRecreated}
                onArticleDuplicated={(doc) => leaveForArticle(doc.id)}
                onDraftDiscarded={(article) => {
                  // The discard was already confirmed in the editor and its
                  // local record is gone, so leaving is part of that same
                  // confirmation: asking again would strand the user on the
                  // inert discarded editor if they cancel the second prompt.
                  markStorageLeaveConfirmed();
                  // A fresh load is the one path that starts the editor from main;
                  // it keeps the discarded text in refs and is keyed by article ID.
                  if (article) {
                    leaveForArticle(article.id);
                  } else {
                    leaveForEditList();
                  }
                }}
                onAuthExpired={() =>
                  handleStopPolling({
                    kind: "auth",
                    message: "認証が切れています。再ログインしてください。",
                  })
                }
                onFatalSyncError={(_code, parts) => handleStopPolling({ kind: "fatal", parts })}
                onRefreshBacklinks={() => {
                  if (client) {
                    void fetchBacklinks(client, openArticle.id);
                  }
                }}
                onOpenList={() => navPane.setOpen(true)}
                onEditorReadyChange={handleEditorReadyChange}
                onRevealEditor={handleRevealEditor}
              />
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
