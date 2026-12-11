import type { ArticleSyncState, CmsErrorCode } from "@cms/api-contract/schemas";
import { describeApiError, type ApiErrorDisplayParts } from "@/lib/api-error-display";

export const POLL_INTERVAL_MS = 10_000;
export const BACKOFF_INITIAL_MS = 10_000;
export const BACKOFF_MAX_MS = 5 * 60 * 1000;

export interface ParsedApiError {
  status: number;
  code?: CmsErrorCode;
  message?: string;
  hint?: string;
  retryAfterSeconds?: number;
  details?: Record<string, unknown>;
}

export class ApiResponseError extends Error {
  readonly parsed: ParsedApiError;

  constructor(parsed: ParsedApiError, message: string) {
    super(message);
    this.name = "ApiResponseError";
    this.parsed = parsed;
  }
}

export type SyncFailureAction =
  | { kind: "auth" }
  | { kind: "conflict" }
  | { kind: "invalid-frontmatter"; parts: ApiErrorDisplayParts }
  | { kind: "missing" }
  | {
      kind: "fatal";
      code: "UPSTREAM_MISCONFIGURED" | "INCOMPATIBLE_API_VERSION";
      parts: ApiErrorDisplayParts;
    }
  | { kind: "unavailable"; retryAfterSeconds?: number };

export function classifySyncError(parsed: ParsedApiError): SyncFailureAction {
  // 403 (account not allowed, origin or audience mismatch) will not clear up
  // by retrying, so it stops syncing like an expired login.
  if (parsed.status === 401 || parsed.status === 403 || parsed.code === "UNAUTHORIZED") {
    return { kind: "auth" };
  }
  if (parsed.status === 409 || parsed.code === "REVISION_CONFLICT") {
    return { kind: "conflict" };
  }
  if (parsed.status === 422 || parsed.code === "INVALID_FRONTMATTER") {
    return {
      kind: "invalid-frontmatter",
      parts: describeApiError({
        code: parsed.code ?? "INVALID_FRONTMATTER",
        hint: parsed.hint,
        status: parsed.status,
      }),
    };
  }
  if (parsed.status === 404 || parsed.code === "NOT_FOUND") {
    return { kind: "missing" };
  }
  if (parsed.code === "UPSTREAM_MISCONFIGURED" || parsed.code === "INCOMPATIBLE_API_VERSION") {
    return {
      kind: "fatal",
      code: parsed.code,
      parts: describeApiError({ code: parsed.code, hint: parsed.hint, status: parsed.status }),
    };
  }
  return { kind: "unavailable", retryAfterSeconds: parsed.retryAfterSeconds };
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
      hint?: string;
      details?: Record<string, unknown>;
    };
  } | null;

  const rawRetry = body?.error?.details?.retryAfterSeconds;
  return {
    status: res.status,
    code: body?.error?.code,
    message: body?.error?.message,
    hint: body?.error?.hint,
    retryAfterSeconds: typeof rawRetry === "number" && rawRetry > 0 ? rawRetry : undefined,
    details: body?.error?.details,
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
