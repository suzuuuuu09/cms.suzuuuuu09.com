import type { CmsRpcClient } from "@cms/api-contract/client";
import type { IndexedAsset } from "@cms/api-contract/schemas";
import { useCallback, useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  FIELD_CLASS,
  FIELD_ERROR_CLASS,
  LIST_ROW_CLASS,
  SEGMENT_GROUP_CLASS,
  segmentClass,
} from "@/components/ui/styles";
import { ApiErrorText } from "@/components/api-error-text";
import { describeApiError, type ApiErrorDisplayParts } from "@/lib/api-error-display";
import { cn } from "@/lib/utils";

interface AssetPanelProps {
  client: CmsRpcClient;
  /** Fetches run only while the tab is selected, so a closed panel never calls the API. */
  active: boolean;
  /** Incremented after an editor upload so an open panel picks up the new asset. */
  refreshToken?: number;
  /** Returns false when the reference cannot be inserted at the cursor (inside code). */
  onInsert: (key: string) => boolean;
  onAuthExpired?: () => void;
}

type AssetMode = "list" | "orphans";

interface ParsedAssetError {
  status: number;
  code?: string;
  hint?: string;
  reason?: string;
  referencedBy?: string[];
}

const SEARCH_DEBOUNCE_MS = 200;

async function parseAssetError(res: {
  status: number;
  json(): Promise<unknown>;
}): Promise<ParsedAssetError> {
  const body = (await res.json().catch(() => null)) as {
    error?: {
      code?: unknown;
      hint?: unknown;
      details?: { reason?: unknown; referencedBy?: unknown };
    };
  } | null;
  const referencedBy = body?.error?.details?.referencedBy;
  return {
    status: res.status,
    code: typeof body?.error?.code === "string" ? body.error.code : undefined,
    hint: typeof body?.error?.hint === "string" ? body.error.hint : undefined,
    reason:
      typeof body?.error?.details?.reason === "string" ? body.error.details.reason : undefined,
    referencedBy: Array.isArray(referencedBy)
      ? referencedBy.filter((id): id is string => typeof id === "string")
      : undefined,
  };
}

function basenameOf(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${trimDecimal(bytes / 1024)} KB`;
  }
  return `${trimDecimal(bytes / (1024 * 1024))} MB`;
}

function trimDecimal(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatUploadedAt(ms: number): string {
  return new Date(ms).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short" });
}

function describeRebuildError(parsed: ParsedAssetError): string {
  if (parsed.status === 503) {
    if (parsed.reason === "storage-limit") {
      return "R2 の無料枠（ストレージ）の上限に近づいているため、索引を再構築できませんでした。しばらくしてからもう一度お試しください。";
    }
    if (parsed.reason === "class-a-limit") {
      return "R2 の書き込み回数の無料枠の上限に近づいているため、索引を再構築できませんでした。しばらくしてからもう一度お試しください。";
    }
    if (parsed.reason === "usage-unavailable") {
      return "R2 の使用量を確認できないため、索引を再構築できませんでした。しばらくしてからもう一度お試しください。";
    }
  }
  return "索引を再構築できませんでした。しばらくしてからもう一度お試しください。";
}

/** Draft-asset manager shown in the editor's side pane (ADR-072 PR 2). */
export function AssetPanel({
  client,
  active,
  refreshToken = 0,
  onInsert,
  onAuthExpired,
}: AssetPanelProps) {
  const [mode, setMode] = useState<AssetMode>("list");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [items, setItems] = useState<IndexedAsset[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [insertError, setInsertError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<ApiErrorDisplayParts | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [rebuilding, setRebuilding] = useState(false);

  // A slower answer for an earlier search or mode must not overwrite a newer one.
  const generationRef = useRef(0);
  const onAuthExpiredRef = useRef(onAuthExpired);
  onAuthExpiredRef.current = onAuthExpired;
  const onInsertRef = useRef(onInsert);
  onInsertRef.current = onInsert;
  const activeRef = useRef(active);
  activeRef.current = active;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const debouncedQueryRef = useRef(debouncedQuery);
  debouncedQueryRef.current = debouncedQuery;

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const fetchAssets = useCallback(
    async (targetMode: AssetMode, targetQuery: string) => {
      const generation = ++generationRef.current;
      setLoading(true);
      setError(null);
      try {
        let data: IndexedAsset[];
        if (targetMode === "orphans") {
          const res = await client.api.assets.orphans.$get();
          if (!res.ok) {
            const parsed = await parseAssetError(res);
            if (generationRef.current !== generation) {
              return;
            }
            if (parsed.status === 401) {
              onAuthExpiredRef.current?.();
            }
            setError(
              "未使用の画像を取得できませんでした。しばらくしてからもう一度お試しください。",
            );
            setLoading(false);
            return;
          }
          data = (await res.json()).data;
          if (targetQuery) {
            const needle = targetQuery.toLowerCase();
            data = data.filter(
              (item) =>
                item.key.toLowerCase().includes(needle) ||
                basenameOf(item.key).toLowerCase().includes(needle),
            );
          }
        } else {
          const res = await client.api.assets.list.$get({
            query: { scope: "draft", ...(targetQuery ? { q: targetQuery } : {}) },
          });
          if (!res.ok) {
            const parsed = await parseAssetError(res);
            if (generationRef.current !== generation) {
              return;
            }
            if (parsed.status === 401) {
              onAuthExpiredRef.current?.();
            }
            setError("画像の一覧を取得できませんでした。しばらくしてからもう一度お試しください。");
            setLoading(false);
            return;
          }
          data = (await res.json()).data;
        }
        if (generationRef.current !== generation) {
          return;
        }
        setItems(data);
        setLoading(false);
      } catch {
        if (generationRef.current !== generation) {
          return;
        }
        setError("画像の一覧を取得できませんでした。しばらくしてからもう一度お試しください。");
        setLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    if (!active) {
      // Discard anything still in flight so it cannot land after the tab closes.
      generationRef.current += 1;
      return;
    }
    void fetchAssets(mode, debouncedQuery);
  }, [active, mode, debouncedQuery, refreshToken, fetchAssets]);

  useEffect(
    () => () => {
      generationRef.current += 1;
    },
    [],
  );

  const handleInsert = (key: string) => {
    if (onInsertRef.current(key)) {
      setInsertError(null);
    } else {
      setInsertError("コードブロックやインラインコード内には挿入できません。");
    }
  };

  const handleDelete = async (key: string) => {
    setDeletingKey(key);
    setDeleteError(null);
    setNotice(null);
    try {
      const res = await client.api.assets.$delete({ query: { key } });
      if (!res.ok) {
        const parsed = await parseAssetError(res);
        if (parsed.status === 401) {
          onAuthExpiredRef.current?.();
          setDeleteError({ message: "認証が切れています。再ログインしてください。" });
          return;
        }
        if (parsed.status === 409 || parsed.code === "ASSET_IN_USE") {
          const referencedBy = parsed.referencedBy ?? [];
          setDeleteError({
            message:
              referencedBy.length > 0
                ? `他の記事で参照されているため削除できません（参照記事: ${referencedBy.join(", ")}）。`
                : "他の記事で参照されているため削除できません。",
          });
          return;
        }
        setDeleteError(describeApiError(parsed));
        return;
      }
      // Invalidate any in-flight fetch so its stale answer cannot resurrect
      // the deleted asset after this point.
      generationRef.current += 1;
      setItems((previous) => previous.filter((item) => item.key !== key));
      setLoading(false);
      setDeleteTarget(null);
      setDeleteError(null);
      setNotice("削除しました。");
    } catch {
      setDeleteError({
        message: "画像を削除できませんでした。しばらくしてからもう一度お試しください。",
      });
    } finally {
      setDeletingKey(null);
    }
  };

  const handleRebuild = async () => {
    setRebuilding(true);
    setError(null);
    setNotice(null);
    try {
      const res = await client.api.assets.index.rebuild.$post();
      if (!res.ok) {
        const parsed = await parseAssetError(res);
        if (parsed.status === 401) {
          onAuthExpiredRef.current?.();
        }
        setError(describeRebuildError(parsed));
        setRebuilding(false);
        return;
      }
      const data = (await res.json()).data;
      setNotice(`索引を再構築しました（${data.count} 件）`);
      setRebuilding(false);
      // The tab, mode, or search may have changed while the rebuild ran;
      // reload only under the latest conditions, and not at all once closed.
      if (activeRef.current) {
        await fetchAssets(modeRef.current, debouncedQueryRef.current);
      }
    } catch {
      setError("索引を再構築できませんでした。しばらくしてからもう一度お試しください。");
      setRebuilding(false);
    }
  };

  const switchMode = (next: AssetMode) => {
    // A pending delete confirmation belongs to the orphan list it was opened in.
    setDeleteTarget(null);
    setDeleteError(null);
    setMode(next);
  };

  return (
    <section aria-label="画像" className="flex flex-col gap-3 p-3 text-sm">
      <div className="flex flex-col gap-2">
        <input
          type="search"
          aria-label="ファイル名で検索"
          placeholder="ファイル名で検索"
          className={FIELD_CLASS}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="flex flex-wrap items-center gap-1">
          <div className={SEGMENT_GROUP_CLASS}>
            <button
              type="button"
              aria-pressed={mode === "list"}
              className={cn(segmentClass(mode === "list"), "h-8")}
              onClick={() => switchMode("list")}
            >
              すべて表示
            </button>
            <button
              type="button"
              aria-pressed={mode === "orphans"}
              className={cn(segmentClass(mode === "orphans"), "h-8")}
              onClick={() => switchMode("orphans")}
            >
              未使用を確認
            </button>
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            disabled={rebuilding}
            onClick={() => void handleRebuild()}
          >
            {rebuilding ? "再構築中…" : "索引を再構築"}
          </Button>
        </div>
      </div>

      {notice && (
        <p role="status" className="inline-flex items-center gap-1 text-sm text-success">
          <Check aria-hidden="true" className="h-4 w-4" />
          {notice}
        </p>
      )}
      {insertError && (
        <p role="alert" className="text-sm text-destructive">
          {insertError}
        </p>
      )}
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
          <Button
            size="sm"
            variant="outline"
            className="h-6"
            disabled={loading}
            onClick={() => void fetchAssets(mode, debouncedQuery)}
          >
            再試行
          </Button>
        </div>
      )}

      {loading && items.length === 0 && (
        <p role="status" className="text-sm text-muted-foreground">
          読み込み中…
        </p>
      )}
      {!loading && !error && items.length === 0 && query && (
        <div className="flex flex-col gap-1">
          <p className="text-sm text-muted-foreground">
            「{query}」に一致する{mode === "orphans" ? "未使用の" : ""}画像はありません。
          </p>
          <div>
            <Button size="sm" variant="outline" className="h-6" onClick={() => setQuery("")}>
              検索をクリア
            </Button>
          </div>
        </div>
      )}
      {!loading && !error && items.length === 0 && !query && (
        <p className="text-sm text-muted-foreground">
          {mode === "orphans" ? "未使用の画像はありません。" : "画像はありません。"}
        </p>
      )}

      <ul className="flex flex-col">
        {items.map((item) => {
          const basename = basenameOf(item.key);
          const confirming = deleteTarget === item.key;
          // The row itself does nothing on tap, so it takes the list look without the hover.
          return (
            <li
              key={item.key}
              className={cn(LIST_ROW_CLASS, "flex-col items-start hover:bg-transparent")}
            >
              <div className="flex w-full items-start gap-2">
                <img
                  src={`/api/assets?key=${encodeURIComponent(item.key)}`}
                  alt={basename}
                  loading="lazy"
                  className="h-12 w-12 shrink-0 rounded border border-border object-cover"
                />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-sm font-medium">{basename}</span>
                  <span className="text-sm text-muted-foreground">
                    {formatSize(item.size)} · {formatUploadedAt(item.uploadedAt)}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 shrink-0"
                  onClick={() => handleInsert(item.key)}
                >
                  挿入
                </Button>
              </div>

              {mode === "orphans" && !confirming && (
                <div>
                  <Button
                    size="sm"
                    variant="destructive"
                    className="h-6"
                    onClick={() => {
                      setDeleteTarget(item.key);
                      setDeleteError(null);
                    }}
                  >
                    削除
                  </Button>
                </div>
              )}

              {mode === "orphans" && confirming && (
                <div className="flex w-full flex-col gap-2 rounded-md border border-destructive/40 p-3">
                  <p className="text-sm">
                    削除すると、履歴から復元した記事で表示できなくなる場合があります。
                  </p>
                  {deleteError && (
                    <p role="alert" className={FIELD_ERROR_CLASS}>
                      <ApiErrorText parts={deleteError} />
                    </p>
                  )}
                  <div className="flex flex-wrap gap-1">
                    <Button
                      size="sm"
                      variant="destructive"
                      className="h-6"
                      disabled={deletingKey === item.key}
                      onClick={() => void handleDelete(item.key)}
                    >
                      {deletingKey === item.key ? "削除中…" : "削除する"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-6"
                      disabled={deletingKey === item.key}
                      onClick={() => {
                        setDeleteTarget(null);
                        setDeleteError(null);
                      }}
                    >
                      キャンセル
                    </Button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {loading && items.length > 0 && (
        <p role="status" className="text-sm text-muted-foreground">
          読み込み中…
        </p>
      )}
    </section>
  );
}
