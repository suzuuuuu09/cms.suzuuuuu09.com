// One converted image into the private bucket (ADR-068). Every write is
// reserved through the write coordinator first, because R2 bills past the
// free tier instead of stopping (ADR-056, ADR-067).
import { CmsApiHttpError, readFrontmatter } from "@cms/api-contract/schemas";
import type { UploadAssetInput } from "@cms/api-contract/server";
import type { R2Write, ReservationResult } from "./write-ledger";
import type { IndexedAsset } from "./asset-index";

// 10 MB keeps a buffered upload well under the Workers Free request limit,
// and the body is hashed whole, so nothing larger is accepted (ADR-068).
const MAX_ASSET_BYTES = 10_000_000;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The only key shape an upload creates, and so the only one a download may serve (ADR-068, ADR-069). */
export const ASSET_KEY_RE = /^assets\/[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]+\.webp$/;
export const BODY_SHA256_METADATA_KEY = "sha256";

/** The metadata of the stored body that a retry reads back to recognise its own write. */
export interface AssetObjectHead {
  customMetadata?: Record<string, string>;
}

/**
 * What a bucket `get` returns: the body as a stream (a download passes it
 * through unread, ADR-069) plus the metadata it was stored with. An upload
 * reads only `text()`, for the idempotency record.
 */
export interface AssetObjectBody {
  body: ReadableStream<Uint8Array>;
  httpMetadata?: { contentType?: string };
  httpEtag?: string;
  text(): Promise<string>;
}

export interface AssetPutOptions {
  // "Write only if nothing is there": the R2 conditional has no exists field,
  // and "*"'s etag matches any stored object, so the write fails when one exists.
  onlyIf: { etagDoesNotMatch: string };
  httpMetadata?: { contentType: string };
  customMetadata?: Record<string, string>;
}

/** One object as a bucket `list` page reports it. */
export interface AssetListObject {
  key: string;
  size: number;
  uploaded?: Date | string | number;
  httpMetadata?: { contentType?: string };
  contentType?: string;
}

export interface AssetListResult {
  objects: AssetListObject[];
  truncated: boolean;
  cursor?: string;
}

/**
 * The part of a bucket binding this upload uses. A conditional `put` that loses
 * its precondition resolves to `null` instead of throwing, on the real binding too.
 * `delete` and `list` stay optional (ADR-072) so existing fake buckets in tests
 * keep working unchanged; the asset manager refuses work they cannot do.
 */
export interface AssetBucket {
  head(key: string): Promise<AssetObjectHead | null>;
  get(key: string): Promise<AssetObjectBody | null>;
  put(key: string, value: Uint8Array | string, options: AssetPutOptions): Promise<unknown | null>;
  delete?(key: string): Promise<void>;
  list?(options?: { prefix?: string; cursor?: string }): Promise<AssetListResult>;
}

export interface AssetUploadDeps {
  bucket?: AssetBucket;
  reserveR2Write: (write: R2Write) => Promise<ReservationResult>;
  /** The article's current frontmatter, or `null` when it does not exist. */
  loadArticleFrontmatterRaw: (articleId: string) => Promise<string | null>;
  /**
   * Records a stored body in the asset index (ADR-072). Best-effort: the body
   * is already in R2, so a failure here is logged and the upload still
   * succeeds; the rebuild API can recover the index afterwards.
   */
  recordAsset?: (entry: IndexedAsset) => Promise<void>;
  now?: () => number;
}

interface IdempotencyRecord {
  inputSha256: string;
  assetKey: string;
}

const CREATE_ONLY: AssetPutOptions["onlyIf"] = { etagDoesNotMatch: "*" };

function validationError(message: string, hint: string): CmsApiHttpError {
  return new CmsApiHttpError(400, "VALIDATION_ERROR", message, { hint });
}

function conflict(message: string, hint: string): CmsApiHttpError {
  return new CmsApiHttpError(409, "ASSET_CONFLICT", message, { hint });
}

function storageUnavailable(message: string, hint: string, reason?: string): CmsApiHttpError {
  return new CmsApiHttpError(503, "ASSET_STORAGE_UNAVAILABLE", message, {
    hint,
    ...(reason !== undefined ? { details: { reason } } : {}),
  });
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isWebP(bytes: Uint8Array): boolean {
  // 12 bytes cover the RIFF container header and the WEBP form type inside it.
  if (bytes.length < 12) {
    return false;
  }
  const text = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  return text(0, 4) === "RIFF" && text(8, 12) === "WEBP";
}

function parseRecord(text: string): IdempotencyRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const { inputSha256, assetKey } = parsed as Record<string, unknown>;
  if (
    typeof inputSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(inputSha256) ||
    typeof assetKey !== "string" ||
    !ASSET_KEY_RE.test(assetKey)
  ) {
    return null;
  }
  return { inputSha256, assetKey };
}

function frontmatterSlug(frontmatterRaw: string, articleId: string): string {
  const read = readFrontmatter(frontmatterRaw);
  const slug = read.ok ? read.fields.slug : undefined;
  // The filename fallback the article list uses would invent a slug for fixed
  // pages here, so only a real frontmatter slug may name an asset (ADR-068).
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    throw new CmsApiHttpError(
      422,
      "INVALID_FRONTMATTER",
      `Article '${articleId}' has no usable slug in its frontmatter.`,
      {
        hint: "Set the article slug to lowercase letters, digits, and single hyphens, then upload again.",
      },
    );
  }
  return slug;
}

export function createAssetUploader(deps: AssetUploadDeps) {
  const now = deps.now ?? Date.now;

  async function reserveOrThrow(write: R2Write): Promise<void> {
    let result: ReservationResult;
    try {
      result = await deps.reserveR2Write(write);
    } catch {
      // A thrown reservation means the ledger could not be read, so the usage
      // is unknown and nothing may be written (ADR-067).
      throw storageUnavailable(
        "The R2 write could not be reserved.",
        "Retry later; nothing was stored.",
        "usage-unavailable",
      );
    }
    if (!result.ok) {
      throw storageUnavailable(
        "The R2 write was refused before it could exceed the free tier.",
        "Retry later or free up R2 usage; nothing was stored.",
        result.reason,
      );
    }
  }

  async function putBody(
    bucket: AssetBucket,
    assetKey: string,
    body: Uint8Array,
    bodySha256: string,
  ): Promise<boolean> {
    const stored = await bucket.put(assetKey, body, {
      onlyIf: CREATE_ONLY,
      httpMetadata: { contentType: "image/webp" },
      customMetadata: { [BODY_SHA256_METADATA_KEY]: bodySha256 },
    });
    return stored !== null;
  }

  // The body is already stored, so an index failure must not fail the upload:
  // the caller already owns a key it can reference, and rebuild recovers the
  // index (ADR-072).
  async function recordStoredAsset(assetKey: string, body: Uint8Array): Promise<void> {
    if (!deps.recordAsset) {
      return;
    }
    try {
      await deps.recordAsset({
        key: assetKey,
        scope: "draft",
        size: body.byteLength,
        contentType: "image/webp",
        uploadedAt: now(),
      });
    } catch (error) {
      console.error(`Asset '${assetKey}' was stored but could not be indexed.`, error);
    }
  }

  return async function uploadAsset(
    input: UploadAssetInput,
  ): Promise<{ key: string; created: boolean }> {
    const { articleId, body } = input;

    if (input.idempotencyKey === null || !IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
      throw validationError(
        "An Idempotency-Key header with 1-128 characters of A-Z, a-z, 0-9, '_' or '-' is required.",
        "Send a fresh Idempotency-Key for this upload operation, and reuse it only to retry the same one.",
      );
    }
    const idempotencyKey = input.idempotencyKey;

    const contentType = input.contentType?.trim().toLowerCase();
    if (contentType !== "image/webp") {
      throw new CmsApiHttpError(
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        "Only a WebP image can be uploaded.",
        { hint: "Convert the image to WebP and send it with Content-Type image/webp." },
      );
    }

    if (body.byteLength === 0) {
      throw validationError(
        "The uploaded image is empty.",
        "Send the converted WebP bytes as the body.",
      );
    }
    if (body.byteLength > MAX_ASSET_BYTES) {
      throw new CmsApiHttpError(413, "PAYLOAD_TOO_LARGE", "The uploaded image is too large.", {
        hint: `Send an image of at most ${MAX_ASSET_BYTES} bytes.`,
      });
    }
    if (!isWebP(body)) {
      throw new CmsApiHttpError(415, "UNSUPPORTED_MEDIA_TYPE", "The body is not a WebP image.", {
        hint: "Convert the image to WebP before uploading; the RIFF/WEBP signature is checked.",
      });
    }

    const bucket = deps.bucket;
    if (!bucket) {
      throw storageUnavailable(
        "The draft asset storage is not configured.",
        "Configure the private R2 binding for draft assets before uploading an image.",
      );
    }

    const bodySha256 = await sha256Hex(body);
    // The key names the operation jointly with its input, so the same key sent
    // with a different article or body is a conflict, never a second upload.
    const inputSha256 = await sha256Hex(`${articleId}\n${contentType}\n${bodySha256}`);
    const recordKey = `idempotency/assets/${await sha256Hex(idempotencyKey)}.json`;

    const existing = await bucket.get(recordKey);
    if (existing) {
      const record = parseRecord(await existing.text());
      if (!record) {
        throw conflict(
          "The idempotency record for this key cannot be read.",
          "Store nothing new; retrying the same operation will not overwrite it.",
        );
      }
      if (record.inputSha256 !== inputSha256) {
        throw conflict(
          "This Idempotency-Key was already used for a different upload.",
          "Retry the original upload with its key, or send this one with a fresh key.",
        );
      }

      const head = await bucket.head(record.assetKey);
      if (head) {
        if (head.customMetadata?.[BODY_SHA256_METADATA_KEY] === bodySha256) {
          return { key: record.assetKey, created: false };
        }
        throw conflict(
          "The asset key already holds a different image.",
          "Nothing was overwritten; retrying will not replace the stored image.",
        );
      }

      // The record survived an earlier attempt that never stored the body, so
      // only the body is owed now: one Class A operation, under the same key.
      await reserveOrThrow({ bytes: body.byteLength, classAOperations: 1 });
      if (!(await putBody(bucket, record.assetKey, body, bodySha256))) {
        throw conflict(
          "The asset key already holds a different image.",
          "Nothing was overwritten; retrying will not replace the stored image.",
        );
      }
      await recordStoredAsset(record.assetKey, body);
      return { key: record.assetKey, created: false };
    }

    // Only a new operation needs a slug to name its asset, so the article is
    // read after the record miss: a retry must return its recorded result
    // even when the article was deleted or its slug changed meanwhile
    // (ADR-068 processing order, ADR-047).
    const frontmatterRaw = await deps.loadArticleFrontmatterRaw(articleId);
    if (frontmatterRaw === null) {
      throw new CmsApiHttpError(404, "NOT_FOUND", `Article '${articleId}' was not found.`);
    }
    const slug = frontmatterSlug(frontmatterRaw, articleId);

    const assetKey = `assets/${slug}-${Math.trunc(now())}.webp`;
    const recordText = JSON.stringify({ inputSha256, assetKey });
    const recordBytes = new TextEncoder().encode(recordText).byteLength;

    await reserveOrThrow({
      bytes: body.byteLength + recordBytes,
      classAOperations: 2,
    });

    const recordStored = await bucket.put(recordKey, recordText, {
      onlyIf: CREATE_ONLY,
      httpMetadata: { contentType: "application/json" },
    });
    if (recordStored === null) {
      // A parallel retry stored its record first. Writing the body anyway
      // could store it under a key the winning record does not name.
      throw conflict(
        "This upload is already in progress under the same Idempotency-Key.",
        "Retry the same operation with the same key to get its result.",
      );
    }

    if (!(await putBody(bucket, assetKey, body, bodySha256))) {
      throw conflict(
        "The asset key already holds a different image.",
        "Nothing was overwritten; retrying will not replace the stored image.",
      );
    }
    await recordStoredAsset(assetKey, body);
    return { key: assetKey, created: true };
  };
}
