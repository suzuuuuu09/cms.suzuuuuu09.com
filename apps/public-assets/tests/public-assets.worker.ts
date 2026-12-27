// Test-only wrapper (ADR-084): runs the real delivery worker against a
// real local bucket binding, with the bucket's `get`/`head` calls counted,
// so a test can prove a request spent at most one read and that a cache
// hit spent none. Seeding goes straight to the real bucket, uncounted.
import worker, { type ExecutionContextLike, type PublicAssetBucket } from "../src/index";

interface RealBucket extends PublicAssetBucket {
  head(key: string): Promise<unknown>;
  put(
    key: string,
    value: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
}

interface Env {
  PUBLIC_ASSETS: RealBucket;
}

const getCalls: string[] = [];
const headCalls: string[] = [];

function countingBucket(
  real: RealBucket,
): PublicAssetBucket & { head(key: string): Promise<unknown> } {
  return {
    get(key, options) {
      getCalls.push(key);
      return real.get(key, options);
    },
    head(key) {
      headCalls.push(key);
      return real.head(key);
    },
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/__seed" && request.method === "POST") {
      const { key, text, contentType } = (await request.json()) as {
        key: string;
        text: string;
        contentType?: string;
      };
      await env.PUBLIC_ASSETS.put(key, text, { httpMetadata: { contentType } });
      return Response.json({ ok: true });
    }

    if (url.pathname === "/__cache-without-length" && request.method === "POST") {
      const { url: cachedUrl, text } = (await request.json()) as { url: string; text: string };
      const chunks = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
      await caches.default.put(
        cachedUrl,
        new Response(chunks, { headers: { "cache-control": "public, max-age=86400" } }),
      );
      return Response.json({ ok: true });
    }

    if (url.pathname === "/__reset" && request.method === "POST") {
      getCalls.length = 0;
      headCalls.length = 0;
      return Response.json({ ok: true });
    }

    // What the Cache API holds, before the worker rewrites it for a client (ADR-108).
    if (url.pathname === "/__cached") {
      const cached = await caches.default.match(url.searchParams.get("url") ?? "");
      return Response.json({ cacheControl: cached?.headers.get("cache-control") ?? null });
    }

    if (url.pathname === "/__counts") {
      return Response.json({ gets: [...getCalls], heads: [...headCalls] });
    }

    return worker.fetch(request, { PUBLIC_ASSETS: countingBucket(env.PUBLIC_ASSETS) }, ctx);
  },
};
