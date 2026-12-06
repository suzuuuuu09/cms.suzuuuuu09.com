import type { ArticleSyncState, CmsErrorCode } from "@cms/api-contract/schemas";

export const POLL_INTERVAL_MS = 10_000;
export const BACKOFF_INITIAL_MS = 10_000;
export const BACKOFF_MAX_MS = 5 * 60 * 1000;

export interface ParsedApiError {
  status: number;
  code?: CmsErrorCode;
  message?: string;
  retryAfterSeconds?: number;
}

export function computeRetryDelayMs(
  consecutiveFailures: number,
  retryAfterSeconds?: number,
  initialMs = BACKOFF_INITIAL_MS,
  maxMs = BACKOFF_MAX_MS,
): number {
  if (typeof retryAfterSeconds === "number" && retryAfterSeconds > 0) {
    return retryAfterSeconds * 1000;
  }
  const shift = Math.max(0, consecutiveFailures - 1);
  return Math.min(initialMs * 2 ** shift, maxMs);
}

export async function parseApiErrorResponse(res: Response): Promise<ParsedApiError> {
  const body = (await res.json().catch(() => null)) as {
    error?: {
      code?: CmsErrorCode;
      message?: string;
      details?: Record<string, unknown>;
    };
  } | null;

  const rawRetry = body?.error?.details?.retryAfterSeconds;
  return {
    status: res.status,
    code: body?.error?.code,
    message: body?.error?.message,
    retryAfterSeconds: typeof rawRetry === "number" && rawRetry > 0 ? rawRetry : undefined,
  };
}

export interface SyncStateDiff {
  changed: boolean;
  mainChanged: boolean;
  openDraftChanged: boolean;
  anyDraftChanged: boolean;
}

export function diffSyncState(
  prev: ArticleSyncState,
  next: ArticleSyncState,
  openArticleId: string | null,
): SyncStateDiff {
  const mainChanged = prev.mainVersion !== next.mainVersion;
  const openDraftChanged =
    openArticleId !== null && prev.drafts[openArticleId] !== next.drafts[openArticleId];

  const prevKeys = Object.keys(prev.drafts);
  const nextKeys = Object.keys(next.drafts);
  const anyDraftChanged =
    prevKeys.length !== nextKeys.length ||
    nextKeys.some((id) => prev.drafts[id] !== next.drafts[id]);

  return {
    changed: mainChanged || anyDraftChanged,
    mainChanged,
    openDraftChanged,
    anyDraftChanged,
  };
}
