// Test-only worker (ADR-068, ADR-069): runs the real uploader and
// downloader against a real local bucket binding, so the conditional-put
// and get behaviour is exercised by workerd itself rather than by the fake
// in fake-asset-bucket.ts.
import { CmsApiHttpError } from "@cms/api-contract/schemas";
import { createAssetDownloader } from "../src/server/r2/asset-download";
import { createAssetUploader, type AssetBucket } from "../src/server/r2/asset-upload";
import type { R2Write } from "../src/server/r2/write-ledger";

interface Env {
  BUCKET: AssetBucket & {
    put(
      key: string,
      value: Uint8Array | string,
      options?: { customMetadata?: Record<string, string> },
    ): Promise<unknown>;
  };
}

const NOW = 1_700_000_000_000;
const reserveCalls: R2Write[] = [];

function downloaderFor(env: Env) {
  return createAssetDownloader({ bucket: env.BUCKET });
}

function uploaderFor(env: Env) {
  // Built per request because the bucket only exists on the request environment.
  return createAssetUploader({
    bucket: env.BUCKET,
    reserveR2Write: async (write) => {
      reserveCalls.push(write);
      return { ok: true as const, reservationId: 1 };
    },
    releaseReservedBytes: async () => {},
    loadArticleFrontmatterRaw: async (articleId) =>
      articleId === "blog/local.md" ? "title: Local\nslug: local-post\n" : null,
    now: () => NOW,
    randomSuffix: () => "0123abcd",
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const headers = { "x-reserve-calls": String(reserveCalls.length) };

    if (url.pathname === "/state") {
      return Response.json({ reserveCalls }, { headers });
    }

    if (url.pathname === "/seed" && request.method === "POST") {
      const { key, text, sha256 } = (await request.json()) as {
        key: string;
        text: string;
        sha256: string;
      };
      await env.BUCKET.put(key, text, { customMetadata: { sha256 } });
      return Response.json({ ok: true }, { headers });
    }

    if (url.pathname === "/inspect") {
      const key = url.searchParams.get("key") ?? "";
      const head = await env.BUCKET.head(key);
      const object = await env.BUCKET.get(key);
      return Response.json(
        {
          exists: head !== null,
          customMetadata: head?.customMetadata ?? null,
          text: object ? await object.text() : null,
        },
        { headers },
      );
    }

    if (url.pathname === "/download") {
      try {
        const result = await downloaderFor(env)({ key: url.searchParams.get("key") ?? "" });
        return Response.json(
          {
            contentType: result.contentType,
            etag: result.etag ?? null,
            text: await new Response(result.body).text(),
          },
          { headers },
        );
      } catch (error) {
        if (error instanceof CmsApiHttpError) {
          return Response.json(error.toBody(), { status: error.status, headers });
        }
        throw error;
      }
    }

    if (url.pathname === "/upload" && request.method === "POST") {
      try {
        // A video arrives as the request stream itself, with its declared
        // length and hash; nothing is buffered here either (ADR-080).
        const isVideo = request.headers.get("content-type")?.trim().toLowerCase() === "video/mp4";
        const lengthHeader = request.headers.get("content-length")?.trim() ?? null;
        const result = await uploaderFor(env)(
          isVideo
            ? {
                articleId: url.searchParams.get("articleId") ?? "",
                contentType: request.headers.get("content-type"),
                idempotencyKey: request.headers.get("idempotency-key"),
                stream: request.body,
                contentLength:
                  lengthHeader !== null && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null,
                contentSha256: request.headers.get("x-cms-content-sha256"),
              }
            : {
                articleId: url.searchParams.get("articleId") ?? "",
                contentType: request.headers.get("content-type"),
                idempotencyKey: request.headers.get("idempotency-key"),
                body: new Uint8Array(await request.arrayBuffer()),
              },
        );
        return Response.json(result, {
          status: result.created ? 201 : 200,
          headers: { "x-reserve-calls": String(reserveCalls.length) },
        });
      } catch (error) {
        if (error instanceof CmsApiHttpError) {
          return Response.json(error.toBody(), {
            status: error.status,
            headers: { "x-reserve-calls": String(reserveCalls.length) },
          });
        }
        throw error;
      }
    }

    return Response.json({ error: "not found" }, { status: 404, headers });
  },
};
