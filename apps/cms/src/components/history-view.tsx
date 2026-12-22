import { ASSET_KEY_RE, extractReferencedAssetKeys } from "@cms/api-contract/assets";
import type { CmsRpcClient } from "@cms/api-contract/client";
import {
  type ArticleVersion,
  frontmatterForPublishedArticle,
  getArticleTypeFromId,
  type IndexedAsset,
  type LifecycleSummary,
  type VersionSummary,
} from "@cms/api-contract/schemas";
import { useEffect, useRef, useState } from "react";
import { ApiErrorText } from "@/components/api-error-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  LIST_ROW_CLASS,
  LIST_ROW_SELECTED_CLASS,
  STICKY_ACTION_BAR_CLASS,
} from "@/components/ui/styles";
import { cn } from "@/lib/utils";
import {
  describeThrownError,
  describeThrownErrorParts,
  formatApiErrorDisplay,
  type ApiErrorDisplayParts,
} from "@/lib/api-error-display";
import { diffHunks } from "@/lib/article-merge";
import { ApiResponseError, parseApiErrorResponse } from "@/lib/sync-polling";

interface HistoryViewProps {
  client: CmsRpcClient;
  articleId: string;
  /** What the editor shows now, as file text; `null` when there is nothing to compare with (ADR-061). */
  currentText: string | null;
  /** The current frontmatter once the article has been published; a restore keeps its publication fields (ADR-114). */
  publishedFrontmatterRaw?: string | null;
  /** Why a restore did not happen, or `null` once it did. The diff on screen is its confirmation. */
  onRestore: (version: ArticleVersion) => Promise<string | null>;
  restoreDisabled?: boolean;
}

type Load<T> =
  | { status: "loading" }
  | { status: "error"; parts: ApiErrorDisplayParts }
  | { status: "ready"; data: T };

const STATE_LABELS: Record<LifecycleSummary["state"], string> = {
  editing: "編集中",
  discarded: "破棄済み",
};

function formatDate(iso: string): string {
  // Seconds included: autosaves a minute apart must not share one label.
  return new Date(iso).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "medium" });
}

/** Frontmatter and body as one text, built the same way for both sides of the diff. */
export function fileText(version: Pick<ArticleVersion, "frontmatterRaw" | "body">): string {
  const { frontmatterRaw, body } = version;
  if (frontmatterRaw === "") {
    return body;
  }

  // YAML typed by hand may lack the last newline; saving adds it, so the diff must too.
  const raw = frontmatterRaw.endsWith("\n") ? frontmatterRaw : `${frontmatterRaw}\n`;
  return `---\n${raw}---\n${body}`;
}

async function readData<T>(res: Response & { json(): Promise<{ data: T }> }): Promise<T> {
  if (!res.ok) {
    const parsed = await parseApiErrorResponse(res);
    throw new ApiResponseError(parsed, formatApiErrorDisplay(parsed));
  }
  return (await res.json()).data;
}

function errorMessage(error: unknown): string {
  return describeThrownError(error);
}

function VersionList({
  client,
  articleId,
  lifecycle,
  selected,
  onSelect,
}: {
  client: CmsRpcClient;
  articleId: string;
  lifecycle: LifecycleSummary;
  selected: string | null;
  onSelect: (commit: string) => void;
}) {
  const [versions, setVersions] = useState<Load<VersionSummary[]> | null>(null);
  const label = `${lifecycle.startedAt ? `${formatDate(lifecycle.startedAt)} から` : "開始日時不明"}`;

  function load() {
    setVersions({ status: "loading" });
    const query =
      lifecycle.state === "editing"
        ? { id: articleId }
        : { id: articleId, lifecycle: lifecycle.lifecycleId ?? "" };
    client.api.articles.history.versions
      .$get({ query })
      .then(readData<VersionSummary[]>)
      .then((data) => setVersions({ status: "ready", data }))
      .catch((error: unknown) =>
        setVersions({ status: "error", parts: describeThrownErrorParts(error) }),
      );
  }

  return (
    // Collapsed by default: a lifecycle can hold hundreds of autosaves, fetched only when opened.
    <details
      className="rounded border border-border"
      onToggle={(event) => {
        if (event.currentTarget.open && versions === null) {
          load();
        }
      }}
    >
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm font-medium">
        <span>{label}</span>
        <Badge variant={lifecycle.state === "editing" ? "secondary" : "outline"}>
          {STATE_LABELS[lifecycle.state]}
        </Badge>
      </summary>
      {versions?.status === "loading" && (
        <p className={`px-3 pb-2 ${FIELD_HINT_CLASS}`}>読み込み中…</p>
      )}
      {versions?.status === "error" && (
        <p role="alert" className={`flex items-center gap-2 px-3 pb-2 ${FIELD_ERROR_CLASS}`}>
          版の一覧を取得できませんでした。
          <ApiErrorText parts={versions.parts} />
          <Button size="sm" variant="outline" className="h-6" onClick={load}>
            再試行
          </Button>
        </p>
      )}
      {versions?.status === "ready" && (
        <ul className="flex flex-col pb-1">
          {versions.data.map((version) => (
            <li key={version.commit}>
              <button
                type="button"
                aria-pressed={selected === version.commit}
                onClick={() => onSelect(version.commit)}
                className={cn(
                  LIST_ROW_CLASS,
                  selected === version.commit && LIST_ROW_SELECTED_CLASS,
                  "flex-col items-start",
                )}
              >
                <span className="text-sm font-medium tabular-nums">
                  {formatDate(version.committedDate)}
                </span>
                <span className="flex flex-wrap gap-1 text-sm text-muted-foreground">
                  <span>{version.actor === "cli" ? "CLI" : "Web"}</span>
                  {version.restoredFrom && (
                    <Badge variant="outline">復元 {version.restoredFrom.slice(0, 7)}</Badge>
                  )}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

function VersionDetail({
  version,
  currentText,
}: {
  version: ArticleVersion;
  currentText: string | null;
}) {
  const text = fileText(version);

  if (currentText === null) {
    return (
      <pre className="whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-sm">{text}</pre>
    );
  }

  const hunks = diffHunks(text, currentText);
  if (hunks.length === 0) {
    return <p className="text-sm text-muted-foreground">現在の内容と同じです。</p>;
  }
  return hunks.map((hunk, index) => (
    // Hunks are recomputed as a whole for each version, so the index is stable within one render.
    <section key={index} className="flex flex-col gap-2 rounded-md border border-border p-3">
      <h3 className="text-sm font-semibold">
        変更 {index + 1}/{hunks.length}
      </h3>
      {/* Side by side only where this view itself is wide; stacked in the side pane. */}
      <div className="grid gap-2 @2xl:grid-cols-2">
        <div>
          <p className="text-sm font-medium text-muted-foreground">選んだ版</p>
          <pre className="whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-sm">
            {hunk.before}
          </pre>
        </div>
        <div>
          <p className="text-sm font-medium text-muted-foreground">現在</p>
          <pre className="whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-sm">
            {hunk.after}
          </pre>
        </div>
      </div>
    </section>
  ));
}

export function HistoryView({
  client,
  articleId,
  currentText,
  publishedFrontmatterRaw = null,
  onRestore,
  restoreDisabled = false,
}: HistoryViewProps) {
  const [lifecycles, setLifecycles] = useState<Load<LifecycleSummary[]>>({ status: "loading" });
  // Bumped by the retry button so a failed read can be taken again in place.
  const [lifecyclesReloadKey, setLifecyclesReloadKey] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [version, setVersion] = useState<Load<ArticleVersion> | null>(null);
  const selectedRef = useRef<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [missingAssetKeys, setMissingAssetKeys] = useState<string[]>([]);
  const [checkingAssets, setCheckingAssets] = useState(false);
  const detailRef = useRef<HTMLDivElement>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);

  // The detail renders after every lifecycle list, far from the version that
  // was tapped; bring it into view (and focus its heading) once it loads.
  useEffect(() => {
    if (version?.status !== "ready") {
      return;
    }
    try {
      detailRef.current?.scrollIntoView?.({ block: "start" });
    } catch {
      // Scrolling is a nicety; a DOM without it must not break the history.
    }
    detailHeadingRef.current?.focus({ preventScroll: true });
  }, [version]);

  useEffect(() => {
    let cancelled = false;
    setLifecycles({ status: "loading" });
    client.api.articles.history
      .$get({ query: { id: articleId } })
      .then(readData<LifecycleSummary[]>)
      .then((data) => !cancelled && setLifecycles({ status: "ready", data }))
      .catch(
        (error: unknown) =>
          !cancelled && setLifecycles({ status: "error", parts: describeThrownErrorParts(error) }),
      );
    return () => {
      cancelled = true;
    };
  }, [client, articleId, lifecyclesReloadKey]);

  function select(commit: string) {
    selectedRef.current = commit;
    setSelected(commit);
    setVersion({ status: "loading" });
    setRestoreError(null);
    setMissingAssetKeys([]);
    setCheckingAssets(false);

    // A slower answer for an earlier click must not replace the latest one.
    const show = (next: Load<ArticleVersion>) => {
      if (selectedRef.current === commit) {
        setVersion(next);
      }
    };
    client.api.articles.version
      .$get({ query: { id: articleId, commit } })
      .then(readData<ArticleVersion>)
      .then((data) => {
        show({ status: "ready", data });
        if (selectedRef.current !== commit) {
          return;
        }

        // Only draft-shaped keys are in the draft index; other referenced
        // names may be public images, which are not indexed (ADR-061).
        const referencedKeys = [
          ...extractReferencedAssetKeys([
            { id: articleId, body: data.body, frontmatterRaw: data.frontmatterRaw },
          ]).keys(),
        ].filter((key) => ASSET_KEY_RE.test(key));
        if (referencedKeys.length === 0) {
          return;
        }

        // The warning must be seen before restore, so restore waits for the
        // index check; a missing key or a failed read does not block it.
        setCheckingAssets(true);
        client.api.assets.list
          .$get({ query: { scope: "draft" } })
          .then(readData<IndexedAsset[]>)
          .then((assets) => {
            if (selectedRef.current !== commit) {
              return;
            }
            const present = new Set(assets.map((asset) => asset.key));
            setMissingAssetKeys(referencedKeys.filter((key) => !present.has(key)));
            setCheckingAssets(false);
          })
          .catch(() => {
            if (selectedRef.current === commit) {
              setMissingAssetKeys([]);
              setCheckingAssets(false);
            }
          });
      })
      .catch((error: unknown) => show({ status: "error", parts: describeThrownErrorParts(error) }));
  }

  // Compared and restored as it would be saved, so the diff shows what the restore does.
  function asSaved(chosen: ArticleVersion): ArticleVersion {
    const type = getArticleTypeFromId(articleId);
    if (publishedFrontmatterRaw === null || type === null) {
      return chosen;
    }
    return {
      ...chosen,
      frontmatterRaw: frontmatterForPublishedArticle(
        type,
        chosen.frontmatterRaw,
        publishedFrontmatterRaw,
      ),
    };
  }
  const restorable = version?.status === "ready" ? asSaved(version.data) : null;
  const keepsPublication =
    version?.status === "ready" && restorable?.frontmatterRaw !== version.data.frontmatterRaw;

  async function restore(chosen: ArticleVersion) {
    setRestoring(true);
    setRestoreError(null);
    try {
      setRestoreError(await onRestore(chosen));
    } catch (error: unknown) {
      setRestoreError(errorMessage(error));
    } finally {
      setRestoring(false);
    }
  }

  return (
    <div
      role="region"
      aria-label="変更履歴"
      // Leaving for the editor now would let typing race the text being replaced.
      inert={restoring}
      className="@container flex flex-1 flex-col gap-3 p-4"
    >
      {lifecycles.status === "loading" && (
        <p className="text-sm text-muted-foreground">読み込み中…</p>
      )}
      {lifecycles.status === "error" && (
        <p role="alert" className={`flex flex-wrap items-center gap-2 ${FIELD_ERROR_CLASS}`}>
          <span>
            変更履歴を取得できませんでした。
            <ApiErrorText parts={lifecycles.parts} />
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-6"
            onClick={() => setLifecyclesReloadKey((key) => key + 1)}
          >
            再試行
          </Button>
        </p>
      )}
      {lifecycles.status === "ready" && lifecycles.data.length === 0 && (
        <p className="text-sm text-muted-foreground">この記事には変更履歴がありません。</p>
      )}
      {lifecycles.status === "ready" &&
        lifecycles.data.map((lifecycle) => (
          <VersionList
            key={lifecycle.lifecycleId ?? "editing"}
            client={client}
            articleId={articleId}
            lifecycle={lifecycle}
            selected={selected}
            onSelect={select}
          />
        ))}

      {version?.status === "loading" && (
        <p className="text-sm text-muted-foreground">版を読み込み中…</p>
      )}
      {version?.status === "error" && (
        <p role="alert" className={`flex flex-wrap items-center gap-2 ${FIELD_ERROR_CLASS}`}>
          <span>
            版を取得できませんでした。
            <ApiErrorText parts={version.parts} />
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-6"
            disabled={selected === null}
            onClick={() => selected !== null && select(selected)}
          >
            再試行
          </Button>
        </p>
      )}
      {restorable && (
        <div ref={detailRef} className="flex scroll-mt-14 flex-col gap-2">
          {missingAssetKeys.length > 0 && (
            <div role="status" className="flex flex-col gap-2">
              <p className="text-sm">
                {`この版が使う非公開の画像のうち ${missingAssetKeys.length} 枚が下書きの画像一覧に見つかりません（未使用として削除された可能性があります）。復元すると画像が表示されないことがあります。`}
              </p>
              <ul className="list-disc pl-5 text-sm">
                {missingAssetKeys.map((key) => (
                  <li key={key}>{key.slice(key.lastIndexOf("/") + 1)}</li>
                ))}
              </ul>
            </div>
          )}
          <h3 ref={detailHeadingRef} tabIndex={-1} className="text-sm font-semibold">
            {formatDate(restorable.committedDate)} の版
            {currentText === null ? "" : "と現在の内容の差分"}
          </h3>
          {keepsPublication && (
            <p className="text-sm text-muted-foreground">公開日と slug は今の値のままです。</p>
          )}
          <VersionDetail version={restorable} currentText={currentText} />
        </div>
      )}
      {/* At the bottom edge so restore is reachable without scrolling past the diff (ADR-089). */}
      {restorable && (
        <div className={cn(STICKY_ACTION_BAR_CLASS, "flex-wrap")}>
          {/* In the bar, not the scrolling diff, so a failed restore is seen where it was pressed. */}
          {restoreError && (
            <p role="alert" className={cn(FIELD_ERROR_CLASS, "basis-full")}>
              {restoreError}
            </p>
          )}
          <Button
            size="sm"
            variant="default"
            disabled={
              restoring || restoreDisabled || checkingAssets || fileText(restorable) === currentText
            }
            onClick={() => void restore(restorable)}
          >
            {restoring ? "復元中…" : "この版を復元"}
          </Button>
        </div>
      )}
    </div>
  );
}
