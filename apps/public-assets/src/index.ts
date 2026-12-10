// Serves the already-published assets on content.suzuuuuu09.com from the
// public R2 bucket (ADR-056, ADR-084). This is a separate Worker from the
// CMS: the CMS sits behind Access, this one is public, and a CMS deploy
// must not be able to take the published images down with it.
//
// Every request costs at most one bucket `get` (ADR-056 caps reads per
// request so the free tier cannot be billed past): the Cache API is
// consulted first, and only a miss reaches R2.

// The DOM lib types `CacheStorage` without the Cloudflare default cache
// this worker reads and writes; only that member is added here.
declare global {
  interface CacheStorage {
    readonly default: Cache;
  }
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export type R2RangeOption = { offset: number; length?: number } | { suffix: number };

export interface PublicAssetObject {
  body: ReadableStream<Uint8Array>;
  /** Total size of the stored object, even when a range was requested. */
  size: number;
  httpMetadata?: { contentType?: string };
  /** Quoted and ready for the `ETag` header, as on a real binding. */
  httpEtag?: string;
  etag?: string;
  /** The range R2 resolved the request to, when one was requested. */
  range?: { offset?: number; length?: number };
}

export interface PublicAssetBucket {
  get(key: string, options?: { range: R2RangeOption }): Promise<PublicAssetObject | null>;
}

export interface PublicAssetsEnv {
  PUBLIC_ASSETS: PublicAssetBucket;
}

const ASSET_PATH_PREFIX = "/assets/";
const PUBLIC_CACHE_CONTROL = "public, max-age=31536000, immutable";
const NOT_FOUND_CACHE_CONTROL = "public, max-age=60";

// Objects that reached the public bucket before the CMS existed may carry
// no httpMetadata; the extension is the only source of a content type left.
const CONTENT_TYPES_BY_EXTENSION: Record<string, string> = {
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webm": "video/webm",
  ".webp": "image/webp",
};

interface ByteRange {
  start?: number;
  end?: number;
  suffix?: number;
}

/**
 * The R2 key for a request path, or `null` when the path is not a single
 * file name under `/assets/`. Anything rejected here is answered 404
 * without touching the bucket: a name with `/` could name another prefix,
 * and `..` must never be able to turn into a traversal after decoding.
 */
function assetKeyFromPath(pathname: string): string | null {
  if (!pathname.startsWith(ASSET_PATH_PREFIX)) {
    return null;
  }
  const encodedName = pathname.slice(ASSET_PATH_PREFIX.length);
  if (encodedName === "") {
    return null;
  }
  let name: string;
  try {
    name = decodeURIComponent(encodedName);
  } catch {
    return null;
  }
  if (name === "" || name === "." || name.includes("/") || name.includes("..")) {
    return null;
  }
  return `assets/${name}`;
}

/**
 * One `bytes=` range, or `null` when the header does not carry exactly one
 * usable range. A malformed or multi-range header is ignored (the full
 * body is served) rather than failing video playback that depends on
 * seeking.
 */
function parseRange(header: string | null): ByteRange | null {
  if (!header) {
    return null;
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  const startText = match?.[1] ?? "";
  const endText = match?.[2] ?? "";
  if (!match || (startText === "" && endText === "")) {
    return null;
  }
  if (startText === "") {
    const suffix = Number.parseInt(endText, 10);
    return suffix > 0 ? { suffix } : null;
  }
  const start = Number.parseInt(startText, 10);
  if (endText === "") {
    return { start };
  }
  const end = Number.parseInt(endText, 10);
  return end >= start ? { start, end } : null;
}

function toR2Range(range: ByteRange): R2RangeOption {
  if (range.suffix !== undefined) {
    return { suffix: range.suffix };
  }
  const start = range.start ?? 0;
  return range.end !== undefined
    ? { offset: start, length: range.end - start + 1 }
    : { offset: start };
}

/** The inclusive byte span a range selects in a body of `total` bytes. */
function resolveRange(range: ByteRange, total: number): { start: number; end: number } | null {
  if (range.suffix !== undefined) {
    if (total === 0 || range.suffix === 0) {
      return null;
    }
    const length = Math.min(range.suffix, total);
    return { start: total - length, end: total - 1 };
  }
  const start = range.start ?? 0;
  if (start >= total) {
    return null;
  }
  const end = range.end !== undefined ? Math.min(range.end, total - 1) : total - 1;
  return end >= start ? { start, end } : null;
}

function contentTypeFor(key: string, stored: string | undefined): string | undefined {
  if (stored) {
    return stored;
  }
  const dot = key.lastIndexOf(".");
  return dot === -1 ? undefined : CONTENT_TYPES_BY_EXTENSION[key.slice(dot).toLowerCase()];
}

function etagFor(object: PublicAssetObject): string | undefined {
  if (object.httpEtag) {
    return object.httpEtag;
  }
  return object.etag ? `"${object.etag}"` : undefined;
}

/**
 * Stores a response in the Cache API without delaying the client. A cache
 * failure must never fail the delivery itself, so it is swallowed here.
 */
async function putInCache(
  ctx: ExecutionContextLike | undefined,
  cacheKey: Request,
  response: Response,
): Promise<void> {
  const put = caches.default.put(cacheKey, response).catch(() => undefined);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(put);
    return;
  }
  await put;
}

function withoutBody(response: Response): Response {
  return new Response(null, { status: response.status, headers: response.headers });
}

function rangeNotSatisfiable(total: string): Response {
  return new Response(null, {
    status: 416,
    headers: { "Content-Range": `bytes */${total}`, "Accept-Ranges": "bytes" },
  });
}

/**
 * Slices a full cached body for a range request. The Cache API normally
 * answers a range match itself; this is the fallback for a runtime that
 * hands back the stored 200 instead.
 */
async function sliceCachedBody(
  cached: Response,
  range: ByteRange,
  isHead: boolean,
): Promise<Response> {
  const bytes = new Uint8Array(await cached.arrayBuffer());
  const resolved = resolveRange(range, bytes.byteLength);
  if (!resolved) {
    return rangeNotSatisfiable(String(bytes.byteLength));
  }
  const headers = new Headers(cached.headers);
  headers.set("Content-Range", `bytes ${resolved.start}-${resolved.end}/${bytes.byteLength}`);
  headers.set("Content-Length", String(resolved.end - resolved.start + 1));
  headers.set("Accept-Ranges", "bytes");
  return new Response(isHead ? null : bytes.slice(resolved.start, resolved.end + 1), {
    status: 206,
    headers,
  });
}

export default {
  async fetch(
    request: Request,
    env: PublicAssetsEnv,
    ctx: ExecutionContextLike,
  ): Promise<Response> {
    const isHead = request.method === "HEAD";

    const key = assetKeyFromPath(new URL(request.url).pathname);
    if (key === null) {
      return new Response(null, { status: 404 });
    }
    if (request.method !== "GET" && !isHead) {
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    }

    const rangeHeader = request.headers.get("Range");
    const range = parseRange(rangeHeader);

    // The cache key is a plain GET without a Range header, so a HEAD can
    // hit what an earlier GET stored (a method-keyed match never would)
    // and a full-body entry stays reusable for every range. The range is
    // presented on the lookup request so the Cache API can answer with
    // the requested slice directly; sliceCachedBody covers runtimes
    // that return the full entry instead.
    const cacheKey = new Request(request.url, { method: "GET" });
    const matchRequest = range
      ? new Request(request.url, { method: "GET", headers: { Range: rangeHeader ?? "" } })
      : cacheKey;
    let cached: Response | undefined;
    try {
      cached = await caches.default.match(matchRequest);
    } catch {
      cached = undefined;
    }
    if (cached) {
      if (cached.status === 200 && range) {
        return sliceCachedBody(cached, range, isHead);
      }
      return isHead ? withoutBody(cached) : cached;
    }

    let object: PublicAssetObject | null;
    try {
      object = await env.PUBLIC_ASSETS.get(key, range ? { range: toR2Range(range) } : undefined);
    } catch (error) {
      // A range past the end of the object is the one expected failure of
      // a ranged get. The total size is unknown without spending the one
      // read this request is allowed, so the completion is left open.
      if (
        range &&
        /not satisfiable/i.test(error instanceof Error ? error.message : String(error))
      ) {
        return rangeNotSatisfiable("*");
      }
      throw error;
    }

    if (!object) {
      // A short-lived entry keeps repeated requests for a missing key
      // from spending a bucket read each: published keys are never
      // overwritten (ADR-041), so a miss here is not about to appear.
      const notFound = new Response(null, {
        status: 404,
        headers: { "Cache-Control": NOT_FOUND_CACHE_CONTROL },
      });
      await putInCache(ctx, cacheKey, notFound.clone());
      return notFound;
    }

    const headers = new Headers();
    const contentType = contentTypeFor(key, object.httpMetadata?.contentType);
    if (contentType) {
      headers.set("Content-Type", contentType);
    }
    const etag = etagFor(object);
    if (etag) {
      headers.set("ETag", etag);
    }
    headers.set("Cache-Control", PUBLIC_CACHE_CONTROL);
    headers.set("Accept-Ranges", "bytes");

    if (range) {
      const resolved =
        object.range?.offset !== undefined && object.range.length !== undefined
          ? {
              start: object.range.offset,
              end: object.range.offset + object.range.length - 1,
            }
          : resolveRange(range, object.size);
      if (!resolved) {
        return rangeNotSatisfiable(String(object.size));
      }
      headers.set("Content-Range", `bytes ${resolved.start}-${resolved.end}/${object.size}`);
      headers.set("Content-Length", String(resolved.end - resolved.start + 1));
      if (isHead) {
        await object.body.cancel().catch(() => undefined);
        return new Response(null, { status: 206, headers });
      }
      return new Response(object.body, { status: 206, headers });
    }

    headers.set("Content-Length", String(object.size));
    if (isHead) {
      // HEAD still spends the one `get` (ADR-084): its result goes into
      // the cache as a full GET entry, so the next request of either
      // method is served without touching the bucket.
      const forCache = new Response(object.body, { status: 200, headers });
      await putInCache(ctx, cacheKey, forCache);
      return new Response(null, { status: 200, headers });
    }

    const response = new Response(object.body, { status: 200, headers });
    await putInCache(ctx, cacheKey, response.clone());
    return response;
  },
};
