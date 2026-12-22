// One converted image or video into the private bucket (ADR-068, ADR-080).
// Every write is reserved through the write coordinator first, because R2
// bills past the free tier instead of stopping (ADR-056, ADR-067).
import { ASSET_KEY_RE, MAX_VIDEO_UPLOAD_BYTES } from "@cms/api-contract/assets";
import { CmsApiHttpError, getArticleTypeFromId, readFrontmatter } from "@cms/api-contract/schemas";
import type { UploadAssetInput } from "@cms/api-contract/server";
import type { R2Write, ReservationResult } from "./write-ledger";
import type { IndexedAsset } from "./asset-index";
import { storageUnavailable } from "./asset-errors";

// 10 MB keeps a buffered upload well under the Workers Free request limit,
// and the body is hashed whole, so nothing larger is accepted (ADR-068).
const MAX_ASSET_BYTES = 10_000_000;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export { ASSET_KEY_RE };
const BODY_SHA256_METADATA_KEY = "sha256";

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
  /** The stored body's byte length; a publication copy reserves from it without buffering (ADR-083). */
  size: number;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  httpEtag?: string;
  text(): Promise<string>;
}

export interface AssetPutOptions {
  // "Write only if nothing is there": the R2 conditional has no exists field,
  // and "*"'s etag matches any stored object, so the write fails when one exists.
  onlyIf: { etagDoesNotMatch: string };
  httpMetadata?: { contentType: string };
  customMetadata?: Record<string, string>;
  // The expected SHA-256 (64 hex chars) of the body; R2 rejects the write
  // when it does not match (ADR-080). Verified against workerd: the string
  // form must be hex, not base64.
  sha256?: string;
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
  put(
    key: string,
    value: Uint8Array | string | ReadableStream<Uint8Array>,
    options: AssetPutOptions,
  ): Promise<unknown | null>;
  delete?(key: string): Promise<void>;
  list?(options?: { prefix?: string; cursor?: string }): Promise<AssetListResult>;
}

export interface AssetUploadDeps {
  bucket?: AssetBucket;
  reserveR2Write: (write: R2Write) => Promise<ReservationResult>;
  /**
   * Gives back the bytes of a reservation whose write provably stored nothing
   * in R2 (ADR-096). Optional like `recordAsset`: without it the reservation
   * simply stays counted until it expires, as before ADR-096.
   */
  releaseReservedBytes?: (reservationId: number) => Promise<void>;
  /** The article's current frontmatter, or `null` when it does not exist. */
  loadArticleFrontmatterRaw: (articleId: string) => Promise<string | null>;
  /**
   * Records a stored body in the asset index (ADR-072). Best-effort: the body
   * is already in R2, so a failure here is logged and the upload still
   * succeeds; the rebuild API can recover the index afterwards.
   */
  recordAsset?: (entry: IndexedAsset) => Promise<void>;
  now?: () => number;
  /**
   * The 8-hex-char suffix separating two keys minted in the same
   * millisecond (ADR-094). Injectable like `now`, so tests are deterministic;
   * production draws it from Web Crypto.
   */
  randomSuffix?: () => string;
}

// Date.now() does not advance within one I/O turn in Workers, so two parallel
// uploads named by slug and millisecond alone would collide on one key.
function randomHexSuffix(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface IdempotencyRecord {
  inputSha256: string;
  assetKey: string;
}

const CREATE_ONLY: AssetPutOptions["onlyIf"] = { etagDoesNotMatch: "*" };

function validationError(message: string, hint: string): CmsApiHttpError {
  return new CmsApiHttpError(400, "VALIDATION_ERROR", message, { hint });
}

/**
 * Whether a bucket `put` failed because R2 rejected the declared SHA-256.
 * Both halves are required: workerd throws a plain `Error` naming the
 * mismatch and ending in error code (10037) — verified against Miniflare —
 * while a storage or network failure throws something else entirely, and
 * must stay a server failure rather than be blamed on the caller's
 * declaration (ADR-080). The wording alone is not enough: another error
 * that merely quotes it must not be read as R2's checksum verdict.
 */
function isSha256MismatchError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("SHA-256 checksum you specified did not match") &&
    error.message.includes("(10037)")
  );
}

function conflict(message: string, hint: string): CmsApiHttpError {
  return new CmsApiHttpError(409, "ASSET_CONFLICT", message, { hint });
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

/** What names an asset: the article's slug, or a fixed page's file name, as it has no slug (ADR-115). */
function assetName(frontmatterRaw: string, articleId: string): string {
  const read = readFrontmatter(frontmatterRaw);
  const frontmatterSlug = read.ok ? read.fields.slug : undefined;
  // A blog or product file name is never used: it may differ from the slug (ADR-068).
  const slug =
    getArticleTypeFromId(articleId) === "page" ? articleId.replace(/\.md$/, "") : frontmatterSlug;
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
  const randomSuffix = deps.randomSuffix ?? randomHexSuffix;

  async function reserveOrThrow(write: R2Write): Promise<number> {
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
    return result.reservationId;
  }

  // Gives back one reservation's bytes, but only on paths where R2 provably
  // stored nothing (ADR-096). A release failure must never replace the error
  // the caller is about to see: at worst the bytes stay reserved until expiry,
  // which only refuses later writes sooner, while masking the real failure
  // would mislead the caller about what happened to their upload.
  async function releaseReservationQuietly(reservationId: number): Promise<void> {
    if (!deps.releaseReservedBytes) {
      return;
    }
    try {
      await deps.releaseReservedBytes(reservationId);
    } catch (error) {
      console.error(`Reserved bytes ${reservationId} could not be released.`, error);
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

  // A video body is streamed straight into R2 (ADR-080): the Worker never
  // buffers it, and the `sha256` put option makes R2 itself reject a body
  // whose bytes do not match the hash the browser declared. workerd throws
  // on a mismatch instead of returning null, so callers map that one failure.
  async function putVideoBody(
    bucket: AssetBucket,
    assetKey: string,
    stream: ReadableStream<Uint8Array>,
    declaredSha256: string,
  ): Promise<boolean> {
    const stored = await bucket.put(assetKey, stream, {
      onlyIf: CREATE_ONLY,
      httpMetadata: { contentType: "video/mp4" },
      customMetadata: { [BODY_SHA256_METADATA_KEY]: declaredSha256 },
      sha256: declaredSha256,
    });
    return stored !== null;
  }

  // Best-effort removal of an idempotency record this call just wrote. Only
  // a *new* video upload whose declared hash R2 rejected cleans up
  // (ADR-080): the record would otherwise pin the operation to a body R2
  // refused, and the same key could never be retried with the corrected
  // hash. Any other failure keeps the record, exactly as the image path
  // does, so the retry can complete the body under the recorded key.
  async function deleteRecordQuietly(bucket: AssetBucket, recordKey: string): Promise<void> {
    if (!bucket.delete) {
      return;
    }
    try {
      await bucket.delete(recordKey);
    } catch (error) {
      console.error(
        `Idempotency record '${recordKey}' could not be removed after a failed video upload.`,
        error,
      );
    }
  }

  // The body is already stored, so an index failure must not fail the upload:
  // the caller already owns a key it can reference, and rebuild recovers the
  // index (ADR-072).
  async function recordStoredAsset(
    assetKey: string,
    entry: { size: number; normalizedContentType: string },
  ): Promise<void> {
    if (!deps.recordAsset) {
      return;
    }
    try {
      await deps.recordAsset({
        key: assetKey,
        scope: "draft",
        size: entry.size,
        contentType: entry.normalizedContentType,
        uploadedAt: now(),
      });
    } catch (error) {
      console.error(`Asset '${assetKey}' was stored but could not be indexed.`, error);
    }
  }

  return async function uploadAsset(
    input: UploadAssetInput,
  ): Promise<{ key: string; created: boolean }> {
    const { articleId } = input;

    if (input.idempotencyKey === null || !IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
      throw validationError(
        "An Idempotency-Key header with 1-128 characters of A-Z, a-z, 0-9, '_' or '-' is required.",
        "Send a fresh Idempotency-Key for this upload operation, and reuse it only to retry the same one.",
      );
    }
    const idempotencyKey = input.idempotencyKey;

    // Images are buffered and hashed here (ADR-068); a video is hashed by the
    // browser and streamed to R2, which checks the declared hash itself
    // (ADR-080). Both feed the same idempotency record below.
    interface PreparedUpload {
      kind: "image" | "video";
      normalizedContentType: "image/webp" | "video/mp4";
      extension: "webp" | "mp4";
      size: number;
      bodySha256: string;
      putPreparedBody: (bucket: AssetBucket, assetKey: string) => Promise<boolean>;
    }

    const contentType = input.contentType?.trim().toLowerCase();
    let prepared: PreparedUpload;
    if (contentType === "image/webp") {
      const body = input.body ?? new Uint8Array();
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
      const bodySha256 = await sha256Hex(body);
      prepared = {
        kind: "image",
        normalizedContentType: "image/webp",
        extension: "webp",
        size: body.byteLength,
        bodySha256,
        putPreparedBody: (bucket, assetKey) => putBody(bucket, assetKey, body, bodySha256),
      };
    } else if (contentType === "video/mp4") {
      const declaredSha256 = input.contentSha256?.trim().toLowerCase() ?? null;
      if (declaredSha256 === null || !/^[0-9a-f]{64}$/.test(declaredSha256)) {
        throw validationError(
          "An x-cms-content-sha256 header with the body's SHA-256 as 64 lowercase hex characters is required for a video upload.",
          "Compute the SHA-256 of the converted MP4 in the browser and send it as that header.",
        );
      }
      const contentLength = input.contentLength ?? null;
      if (contentLength === null || !Number.isSafeInteger(contentLength) || contentLength <= 0) {
        throw validationError(
          "A Content-Length header with the video body's byte length is required for a video upload.",
          "Send the MP4 with a known Content-Length; a chunked body cannot be stored.",
        );
      }
      if (contentLength > MAX_VIDEO_UPLOAD_BYTES) {
        throw new CmsApiHttpError(413, "PAYLOAD_TOO_LARGE", "The uploaded video is too large.", {
          hint: `Send a video of at most ${MAX_VIDEO_UPLOAD_BYTES} bytes.`,
        });
      }
      const stream = input.stream ?? null;
      if (stream === null) {
        throw validationError(
          "The uploaded video is empty.",
          "Send the converted MP4 bytes as the body.",
        );
      }
      prepared = {
        kind: "video",
        normalizedContentType: "video/mp4",
        extension: "mp4",
        size: contentLength,
        bodySha256: declaredSha256,
        putPreparedBody: (bucket, assetKey) =>
          putVideoBody(bucket, assetKey, stream, declaredSha256),
      };
    } else {
      throw new CmsApiHttpError(
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        "Only a WebP image or an MP4 video can be uploaded.",
        {
          hint: "Convert the image to WebP or the video to MP4, and send it with the matching Content-Type.",
        },
      );
    }

    // A video `put` that R2 rejects for a hash mismatch throws instead of
    // returning null; that one failure is the caller's wrong declaration,
    // not a server fault (ADR-080). Every other failure — an R2 outage, a
    // dropped stream — propagates untouched, as it does for images, so a
    // storage failure is never reported as the caller's mistake.
    function shaMismatchError(): CmsApiHttpError {
      return validationError(
        "The declared SHA-256 does not match the uploaded video.",
        "Recompute the SHA-256 of the converted MP4 and upload it again; the mismatched body was not stored.",
      );
    }

    function mapVideoPutError(error: unknown): unknown {
      return prepared.kind === "video" && isSha256MismatchError(error) ? shaMismatchError() : error;
    }

    // Conflict wording keeps the image path's original text (ADR-068); only
    // a video names the stored thing generically.
    const storedNoun = prepared.kind === "video" ? "asset" : "image";
    const differentAsset = () =>
      conflict(
        `The asset key already holds a different ${storedNoun}.`,
        `Nothing was overwritten; retrying will not replace the stored ${storedNoun}.`,
      );

    const bucket = deps.bucket;
    if (!bucket) {
      throw storageUnavailable(
        "The draft asset storage is not configured.",
        "Configure the private R2 binding for draft assets before uploading an image or video.",
      );
    }

    const { bodySha256 } = prepared;
    // The key names the operation jointly with its input, so the same key sent
    // with a different article or body is a conflict, never a second upload.
    const inputSha256 = await sha256Hex(
      `${articleId}\n${prepared.normalizedContentType}\n${bodySha256}`,
    );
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
        throw differentAsset();
      }

      // The record survived an earlier attempt that never stored the body, so
      // only the body is owed now: one Class A operation, under the same key.
      const reservationId = await reserveOrThrow({ bytes: prepared.size, classAOperations: 1 });
      let completed: boolean;
      try {
        completed = await prepared.putPreparedBody(bucket, record.assetKey);
      } catch (error) {
        // R2 rejected the declared hash, so this attempt stored nothing and
        // its bytes can be given back; any other failure may still have
        // reached R2 and keeps the reservation (ADR-096).
        if (prepared.kind === "video" && isSha256MismatchError(error)) {
          await releaseReservationQuietly(reservationId);
        }
        throw mapVideoPutError(error);
      }
      if (!completed) {
        throw differentAsset();
      }
      await recordStoredAsset(record.assetKey, prepared);
      return { key: record.assetKey, created: false };
    }

    // Only a new operation needs a name for its asset, so the article is
    // read after the record miss: a retry must return its recorded result
    // even when the article was deleted or its slug changed meanwhile
    // (ADR-068 processing order, ADR-047).
    const frontmatterRaw = await deps.loadArticleFrontmatterRaw(articleId);
    if (frontmatterRaw === null) {
      throw new CmsApiHttpError(404, "NOT_FOUND", `Article '${articleId}' was not found.`);
    }
    const name = assetName(frontmatterRaw, articleId);

    const assetKey = `assets/${name}-${Math.trunc(now())}-${randomSuffix()}.${prepared.extension}`;
    const recordText = JSON.stringify({ inputSha256, assetKey });
    const recordBytes = new TextEncoder().encode(recordText).byteLength;

    const reservationId = await reserveOrThrow({
      bytes: prepared.size + recordBytes,
      classAOperations: 2,
    });

    const recordStored = await bucket.put(recordKey, recordText, {
      onlyIf: CREATE_ONLY,
      httpMetadata: { contentType: "application/json" },
    });
    if (recordStored === null) {
      // A parallel retry stored its record first. Writing the body anyway
      // could store it under a key the winning record does not name. This
      // attempt stored nothing, so its reserved bytes are given back
      // (ADR-096); the Class A count stays, as R2 billed the attempt.
      await releaseReservationQuietly(reservationId);
      throw conflict(
        "This upload is already in progress under the same Idempotency-Key.",
        "Retry the same operation with the same key to get its result.",
      );
    }

    let stored: boolean;
    try {
      stored = await prepared.putPreparedBody(bucket, assetKey);
    } catch (error) {
      // R2 refused this new video's body for a hash mismatch: remove the
      // record written above so no idempotency record remains for a body
      // that was never stored, and the corrected upload can retry under a
      // fresh key (ADR-080). Any other failure keeps the record — the retry
      // then completes the body under the recorded key, as for images.
      if (prepared.kind === "video" && isSha256MismatchError(error)) {
        await deleteRecordQuietly(bucket, recordKey);
        // R2 refused the body and the record just written is removed again,
        // so nothing of this attempt remains stored and its reserved bytes
        // are given back (ADR-096).
        await releaseReservationQuietly(reservationId);
        throw shaMismatchError();
      }
      throw error;
    }
    if (!stored) {
      throw differentAsset();
    }
    await recordStoredAsset(assetKey, prepared);
    return { key: assetKey, created: true };
  };
}
