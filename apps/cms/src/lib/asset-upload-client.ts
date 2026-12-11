// Uploads one converted image to POST /api/assets (ADR-068) through
// XMLHttpRequest (ADR-070): fetch cannot report upload progress, and an
// explicit abort is what the editor's cancel button needs. One prepared
// operation keeps its bytes and idempotency key, so the user's manual
// retry after a failure or cancel repeats the same operation (ADR-047
// forbids automatic retries).
import {
  CMS_API_VERSION,
  CMS_CLIENT_API_VERSION_HEADER,
  CMS_CONTENT_SHA256_HEADER,
} from "@cms/api-contract/schemas";
import { formatApiErrorDisplay } from "@/lib/api-error-display";

export interface AssetUploadProgress {
  loaded: number;
  total: number;
  /** 0-100 when the browser can measure the body, otherwise null. */
  percent: number | null;
}

export interface AssetUploadProgressEventLike {
  loaded: number;
  total: number;
  lengthComputable: boolean;
}

/** The slice of XMLHttpRequest this client uses; tests substitute a fake. */
export interface AssetUploadXhr {
  open(method: string, url: string, async: boolean): void;
  setRequestHeader(name: string, value: string): void;
  send(body?: Blob): void;
  abort(): void;
  withCredentials: boolean;
  status: number;
  responseText: string;
  upload: { onprogress: ((event: AssetUploadProgressEventLike) => void) | null };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
}

export type AssetUploadErrorKind = "http" | "network" | "aborted" | "invalid-response";

export class AssetUploadError extends Error {
  readonly kind: AssetUploadErrorKind;
  readonly status?: number;
  readonly code?: string;
  readonly reason?: string;
  /**
   * False when resending the same bytes under the same idempotency key cannot
   * succeed (a 409 conflict): the stored asset is never overwritten, so the
   * user must pick the file again for a fresh upload instead of retrying.
   */
  readonly canRetry: boolean;

  constructor(
    kind: AssetUploadErrorKind,
    message: string,
    options: { status?: number; code?: string; reason?: string; canRetry?: boolean } = {},
  ) {
    super(message);
    this.name = "AssetUploadError";
    this.kind = kind;
    this.status = options.status;
    this.code = options.code;
    this.reason = options.reason;
    this.canRetry = options.canRetry ?? true;
  }
}

/** The Japanese reason shown for a server refusal (ADR-070, ADR-080). */
function describeAssetUploadError(input: {
  status: number;
  code?: string;
  reason?: string;
  hint?: string;
  media?: "image" | "video";
}): string {
  const noun = input.media === "video" ? "動画" : "画像";
  if (input.status === 413 || input.code === "PAYLOAD_TOO_LARGE") {
    return input.media === "video"
      ? "動画が大きすぎます（95 MB 以下にしてください）。"
      : "画像が大きすぎます（10 MB 以下にしてください）。";
  }
  if (input.status === 415 || input.code === "UNSUPPORTED_MEDIA_TYPE") {
    return input.media === "video"
      ? "MP4 形式の動画でないためアップロードできませんでした。"
      : "WebP 形式の画像でないためアップロードできませんでした。";
  }
  if (input.status === 422 || input.code === "INVALID_FRONTMATTER") {
    return "記事に slug が設定されていないためアップロードできません。記事情報で slug を設定してください。";
  }
  if (input.status === 409 || input.code === "ASSET_CONFLICT") {
    return `同じ${noun}のアップロードが競合しました。このまま再試行しても完了しません。ファイルを選び直して、もう一度アップロードしてください。`;
  }
  if (input.status === 503 || input.code === "ASSET_STORAGE_UNAVAILABLE") {
    if (input.reason === "storage-limit") {
      return `R2 の無料枠の上限に近づいているため、${noun}を保存できませんでした。`;
    }
    if (input.reason === "class-a-limit") {
      return `R2 の書き込み回数の無料枠の上限に近づいているため、${noun}を保存できませんでした。`;
    }
    if (input.reason === "usage-unavailable") {
      return `R2 の使用量を確認できないため、${noun}を保存できませんでした。`;
    }
    return `${noun}の保存先がまだ設定されていません。`;
  }
  if (input.status === 401 || input.status === 403) {
    return "認証が切れているためアップロードできません。再ログインしてください。";
  }
  if (input.status === 404) {
    return "記事が見つかりませんでした。";
  }
  if (input.status === 400) {
    return "アップロードの内容が正しくありませんでした。";
  }
  // No scene-specific sentence above: fall back to the shared Japanese
  // wording for the code instead of the server's English message.
  return input.code
    ? formatApiErrorDisplay({ code: input.code, hint: input.hint })
    : `アップロードに失敗しました（HTTP ${input.status}）。`;
}

function assetUploadUrl(baseUrl: string, articleId: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}/api/assets?articleId=${encodeURIComponent(articleId)}`;
}

interface ParsedErrorBody {
  code?: string;
  hint?: string;
  reason?: string;
}

function parseErrorBody(responseText: string): ParsedErrorBody {
  try {
    const parsed = JSON.parse(responseText) as {
      error?: { code?: unknown; hint?: unknown; details?: { reason?: unknown } };
    };
    return {
      code: typeof parsed.error?.code === "string" ? parsed.error.code : undefined,
      hint: typeof parsed.error?.hint === "string" ? parsed.error.hint : undefined,
      reason:
        typeof parsed.error?.details?.reason === "string" ? parsed.error.details.reason : undefined,
    };
  } catch {
    return {};
  }
}

export interface PreparedAssetUpload {
  readonly url: string;
  readonly idempotencyKey: string;
  send(callbacks?: { onProgress?: (progress: AssetUploadProgress) => void }): {
    promise: Promise<{ key: string }>;
    abort: () => void;
  };
}

export interface AssetUploaderOptions {
  baseUrl: string;
  createXhr?: () => AssetUploadXhr;
  createIdempotencyKey?: () => string;
}

function defaultCreateXhr(): AssetUploadXhr {
  return new XMLHttpRequest() as unknown as AssetUploadXhr;
}

function defaultIdempotencyKey(): string {
  return crypto.randomUUID();
}

export class AssetUploader {
  readonly #baseUrl: string;
  readonly #createXhr: () => AssetUploadXhr;
  readonly #createIdempotencyKey: () => string;

  constructor(options: AssetUploaderOptions) {
    this.#baseUrl = options.baseUrl;
    this.#createXhr = options.createXhr ?? defaultCreateXhr;
    this.#createIdempotencyKey = options.createIdempotencyKey ?? defaultIdempotencyKey;
  }

  /**
   * One upload operation: the same bytes and key go out on every `send`,
   * so a manual retry cannot create a second asset (ADR-068).
   */
  prepare(
    blob: Blob,
    articleId: string,
    options: {
      idempotencyKey?: string;
      /** Defaults to the blob's image type; a video passes `video/mp4` (ADR-080). */
      contentType?: string;
      media?: "image" | "video";
      /** Hex SHA-256 of a video blob, sent for R2 to check (ADR-080). */
      contentSha256?: string;
    } = {},
  ): PreparedAssetUpload {
    const url = assetUploadUrl(this.#baseUrl, articleId);
    const idempotencyKey = options.idempotencyKey ?? this.#createIdempotencyKey();
    const contentType = options.contentType ?? "image/webp";
    const media = options.media ?? (contentType === "video/mp4" ? "video" : "image");
    const contentSha256 = options.contentSha256;
    const createXhr = this.#createXhr;

    return {
      url,
      idempotencyKey,
      send(callbacks = {}) {
        const xhr = createXhr();

        const promise = new Promise<{ key: string }>((resolve, reject) => {
          xhr.upload.onprogress = (event) => {
            callbacks.onProgress?.({
              loaded: event.loaded,
              total: event.total,
              percent:
                event.lengthComputable && event.total > 0
                  ? Math.round((event.loaded / event.total) * 100)
                  : null,
            });
          };
          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              let key: unknown;
              try {
                key = (JSON.parse(xhr.responseText) as { data?: { key?: unknown } }).data?.key;
              } catch {
                key = undefined;
              }
              if (typeof key === "string" && key) {
                resolve({ key });
              } else {
                reject(
                  new AssetUploadError(
                    "invalid-response",
                    "サーバーからの応答を読み取れませんでした。",
                    { status: xhr.status },
                  ),
                );
              }
              return;
            }
            const parsed = parseErrorBody(xhr.responseText);
            reject(
              new AssetUploadError(
                "http",
                describeAssetUploadError({ status: xhr.status, ...parsed, media }),
                {
                  status: xhr.status,
                  code: parsed.code,
                  reason: parsed.reason,
                  // A conflict keeps the stored asset: the same key and bytes
                  // would only be refused again (ADR-068).
                  canRetry: xhr.status !== 409 && parsed.code !== "ASSET_CONFLICT",
                },
              ),
            );
          };
          xhr.onerror = () => {
            reject(
              new AssetUploadError(
                "network",
                "ネットワークに接続できなかったためアップロードできませんでした。",
              ),
            );
          };
          xhr.onabort = () => {
            reject(new AssetUploadError("aborted", "アップロードをキャンセルしました。"));
          };

          xhr.open("POST", url, true);
          // Same-origin cookie auth, like the RPC client (ADR-070).
          xhr.withCredentials = true;
          xhr.setRequestHeader("Content-Type", contentType);
          xhr.setRequestHeader("Idempotency-Key", idempotencyKey);
          if (contentSha256 !== undefined) {
            xhr.setRequestHeader(CMS_CONTENT_SHA256_HEADER, contentSha256);
          }
          xhr.setRequestHeader(CMS_CLIENT_API_VERSION_HEADER, CMS_API_VERSION);
          xhr.send(blob);
        });

        return { promise, abort: () => xhr.abort() };
      },
    };
  }
}
