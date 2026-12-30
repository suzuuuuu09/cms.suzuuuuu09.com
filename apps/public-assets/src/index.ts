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
// The edge copy outlives a deleted object, and nothing here can purge it in
// every data center, so it expires within a day (ADR-108).
const EDGE_CACHE_CONTROL = "public, max-age=86400";
const NOT_FOUND_CACHE_CONTROL = "public, max-age=60";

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

function parseSingleRange(header: string | null): ByteRange | null {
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

function addSecurityHeaders(headers: Headers): Headers {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  return headers;
}

function clientHeadersFor(cached: Response): Headers {
  const headers = new Headers(cached.headers);
  if (!cached.ok) {
    return headers;
  }
  headers.set("Cache-Control", PUBLIC_CACHE_CONTROL);
  return addSecurityHeaders(headers);
}

function forEdgeCache(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", EDGE_CACHE_CONTROL);
  return new Response(response.body, { status: response.status, headers });
}

async function cancelBody(body: ReadableStream<Uint8Array> | null | undefined): Promise<void> {
  await body?.cancel().catch(() => undefined);
}

async function withoutBody(response: Response): Promise<Response> {
  await cancelBody(response.body);
  return new Response(null, {
    status: response.status,
    headers: clientHeadersFor(response),
  });
}

function rangeNotSatisfiable(total: string): Response {
  return new Response(null, {
    status: 416,
    headers: { "Content-Range": `bytes */${total}`, "Accept-Ranges": "bytes" },
  });
}

function sliceStream(
  source: ReadableStream<Uint8Array>,
  start: number,
  end: number,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let position = 0;
  let finished = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) {
        return;
      }
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            finished = true;
            controller.close();
            return;
          }
          if (!value) {
            continue;
          }
          const chunkStart = position;
          position += value.byteLength;
          if (position - 1 < start) {
            continue;
          }
          const from = Math.max(0, start - chunkStart);
          const to = Math.min(value.byteLength, end - chunkStart + 1);
          if (to > from) {
            controller.enqueue(value.subarray(from, to));
          }
          if (position - 1 >= end) {
            finished = true;
            controller.close();
            await reader.cancel().catch(() => undefined);
          }
          return;
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

async function sliceCachedBody(
  cached: Response,
  range: ByteRange,
  isHead: boolean,
): Promise<Response> {
  const headers = clientHeadersFor(cached);
  headers.set("Accept-Ranges", "bytes");
  const lengthHeader = cached.headers.get("content-length")?.trim() ?? "";
  if (/^\d+$/.test(lengthHeader) && cached.body) {
    const total = Number(lengthHeader);
    const resolved = resolveRange(range, total);
    if (!resolved) {
      await cancelBody(cached.body);
      return rangeNotSatisfiable(String(total));
    }
    headers.set("Content-Range", `bytes ${resolved.start}-${resolved.end}/${total}`);
    headers.set("Content-Length", String(resolved.end - resolved.start + 1));
    if (isHead) {
      await cancelBody(cached.body);
      return new Response(null, { status: 206, headers });
    }
    return new Response(sliceStream(cached.body, resolved.start, resolved.end), {
      status: 206,
      headers,
    });
  }
  const bytes = new Uint8Array(await cached.arrayBuffer());
  const resolved = resolveRange(range, bytes.byteLength);
  if (!resolved) {
    return rangeNotSatisfiable(String(bytes.byteLength));
  }
  headers.set("Content-Range", `bytes ${resolved.start}-${resolved.end}/${bytes.byteLength}`);
  headers.set("Content-Length", String(resolved.end - resolved.start + 1));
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

    const url = new URL(request.url);
    const key = assetKeyFromPath(url.pathname);
    if (key === null) {
      return new Response(null, { status: 404 });
    }
    if (request.method !== "GET" && !isHead) {
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    }

    const rangeHeader = request.headers.get("Range");
    const range = parseSingleRange(rangeHeader);

    const name = key.slice("assets/".length);
    // Without `ignoreMethod`, `cache.match` misses a stored GET when asked with a HEAD request.
    const cacheKey = new Request(new URL(`/assets/${encodeURIComponent(name)}`, url.origin), {
      method: "GET",
    });
    let cached: Response | undefined;
    try {
      cached = await caches.default.match(cacheKey);
    } catch {
      cached = undefined;
    }
    if (cached) {
      if (cached.status === 200 && range) {
        return sliceCachedBody(cached, range, isHead);
      }
      if (isHead) {
        return withoutBody(cached);
      }
      return new Response(cached.body, {
        status: cached.status,
        headers: clientHeadersFor(cached),
      });
    }

    let object: PublicAssetObject | null;
    try {
      object = await env.PUBLIC_ASSETS.get(key, range ? { range: toR2Range(range) } : undefined);
    } catch (error) {
      // R2 throws when the range starts at or past the end of the object, but workerd's message
      // for it varies by the range form, so an R2 outage is answered 416 as well (ADR-084).
      if (range) {
        return rangeNotSatisfiable("*");
      }
      throw error;
    }

    if (!object) {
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
    addSecurityHeaders(headers);

    if (range) {
      const resolved =
        object.range?.offset !== undefined && object.range.length !== undefined
          ? {
              start: object.range.offset,
              end: object.range.offset + object.range.length - 1,
            }
          : resolveRange(range, object.size);
      if (!resolved || resolved.end < resolved.start) {
        await cancelBody(object.body);
        return rangeNotSatisfiable(String(object.size));
      }
      headers.set("Content-Range", `bytes ${resolved.start}-${resolved.end}/${object.size}`);
      headers.set("Content-Length", String(resolved.end - resolved.start + 1));
      if (isHead) {
        await cancelBody(object.body);
        return new Response(null, { status: 206, headers });
      }
      return new Response(object.body, { status: 206, headers });
    }

    headers.set("Content-Length", String(object.size));
    if (isHead) {
      const forCache = new Response(object.body, { status: 200, headers });
      await putInCache(ctx, cacheKey, forEdgeCache(forCache));
      return new Response(null, { status: 200, headers });
    }

    const response = new Response(object.body, { status: 200, headers });
    await putInCache(ctx, cacheKey, forEdgeCache(response.clone()));
    return response;
  },
};
