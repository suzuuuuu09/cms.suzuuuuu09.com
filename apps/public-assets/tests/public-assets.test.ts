// The delivery worker (ADR-084) against a real local bucket and Cache
// API, so the range and cache behaviour is exercised by workerd itself
// rather than assumed. The test wrapper counts bucket reads; seeding does
// not go through the counter.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { build } from "vite-plus";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

const PUBLIC_CACHE_CONTROL = "public, max-age=31536000, immutable";

function expectSecurityHeaders(
  res: { headers: { get(name: string): string | null } },
  label?: string,
): void {
  expect(res.headers.get("x-content-type-options"), label).toBe("nosniff");
  expect(res.headers.get("content-security-policy"), label).toBe("default-src 'none'; sandbox");
}

let script: string;
let storageDir: string;
let worker: Miniflare | undefined;

beforeAll(async () => {
  const output = await build({
    configFile: false,
    logLevel: "error",
    build: {
      write: false,
      minify: false,
      lib: {
        entry: resolve(import.meta.dirname, "public-assets.worker.ts"),
        formats: ["es"],
      },
      rolldownOptions: { external: ["cloudflare:workers"] },
    },
  });
  const [bundle] = Array.isArray(output) ? output : [output];
  if (!bundle || !("output" in bundle)) {
    throw new Error("The public assets worker was not bundled.");
  }
  script = bundle.output[0].code;
});

beforeEach(() => {
  storageDir = mkdtempSync(join(tmpdir(), "public-assets-"));
});

afterEach(async () => {
  await worker?.dispose();
  worker = undefined;
  rmSync(storageDir, { recursive: true, force: true });
});

async function startWorker() {
  await worker?.dispose();
  const started = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: "2026-02-24",
      r2Buckets: { PUBLIC_ASSETS: "public-assets-test" },
      resourcePersistencePath: storageDir,
    }),
  );
  worker = started;
  return started;
}

async function seed(started: Miniflare, key: string, text: string, contentType?: string) {
  const res = await started.dispatchFetch("http://localhost/__seed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key, text, contentType }),
  });
  expect(res.status).toBe(200);
}

async function resetCounts(started: Miniflare) {
  await started.dispatchFetch("http://localhost/__reset", { method: "POST" });
}

async function counts(started: Miniflare): Promise<{ gets: string[]; heads: string[] }> {
  const res = await started.dispatchFetch("http://localhost/__counts");
  return (await res.json()) as { gets: string[]; heads: string[] };
}

function assetUrl(filename: string): string {
  return `http://localhost/assets/${encodeURIComponent(filename)}`;
}

const EXISTING_NAMES = [
  { filename: "photo-1700000000000.webp", contentType: "image/webp", text: "webp-body" },
  { filename: "日本語ファイル-1700000000000.webp", contentType: "image/webp", text: "jp-body" },
  { filename: "photo~1-1700000000000.webp", contentType: "image/webp", text: "tilde-body" },
  { filename: "clip-1700000000000.webm", contentType: "video/webm", text: "webm-body" },
  { filename: "clip-1700000000000.mp4", contentType: "video/mp4", text: "mp4-body" },
];

describe("public asset delivery worker (ADR-084)", () => {
  it("serves existing asset names with content type, etag and immutable cache control", async () => {
    const started = await startWorker();

    for (const { filename, contentType, text } of EXISTING_NAMES) {
      const key = `assets/${filename}`;
      await seed(started, key, text, contentType);
      await resetCounts(started);

      const res = await started.dispatchFetch(assetUrl(filename));

      expect(res.status, filename).toBe(200);
      expect(res.headers.get("content-type"), filename).toBe(contentType);
      expect(res.headers.get("etag"), filename).toMatch(/^".+"$/);
      expect(res.headers.get("cache-control"), filename).toBe(PUBLIC_CACHE_CONTROL);
      expectSecurityHeaders(res, filename);
      expect(res.headers.get("content-length"), filename).toBe(
        String(new TextEncoder().encode(text).byteLength),
      );
      expect(await res.text(), filename).toBe(text);
      expect(await counts(started), filename).toEqual({ gets: [key], heads: [] });
    }
  });

  it("answers a second request from the cache without reading the bucket again", async () => {
    const started = await startWorker();
    const filename = "photo-1700000000000.webp";
    const key = `assets/${filename}`;
    await seed(started, key, "cached-body", "image/webp");
    await resetCounts(started);

    const first = await started.dispatchFetch(assetUrl(filename));
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("cached-body");
    expect((await counts(started)).gets).toEqual([key]);

    const second = await started.dispatchFetch(assetUrl(filename));
    expect(second.status).toBe(200);
    expect(second.headers.get("cache-control")).toBe(PUBLIC_CACHE_CONTROL);
    expectSecurityHeaders(second);
    expect(await second.text()).toBe("cached-body");
    expect((await counts(started)).gets).toEqual([key]);
  });

  it("serves query and percent-encoding variants of one name from a single cache entry", async () => {
    const started = await startWorker();
    const filename = "photo-1700000000000.webp";
    const key = `assets/${filename}`;
    await seed(started, key, "shared-body", "image/webp");
    await resetCounts(started);

    const urls = [
      `${assetUrl(filename)}?v=1`,
      `${assetUrl(filename)}?v=2`,
      "http://localhost/assets/%70hoto-1700000000000.webp",
    ];
    for (const url of urls) {
      const res = await started.dispatchFetch(url);
      expect(res.status, url).toBe(200);
      expect(await res.text(), url).toBe("shared-body");
      expect((await counts(started)).gets, url).toEqual([key]);
    }
  });

  it("does not share a cache entry between different decoded names", async () => {
    const started = await startWorker();
    const first = "photo-1700000000000.webp";
    const second = "photo-1700000000001.webp";
    await seed(started, `assets/${first}`, "first-body", "image/webp");
    await seed(started, `assets/${second}`, "second-body", "image/webp");
    await resetCounts(started);

    const firstRes = await started.dispatchFetch(`${assetUrl(first)}?v=1`);
    expect(firstRes.status).toBe(200);
    expect(await firstRes.text()).toBe("first-body");

    const secondRes = await started.dispatchFetch(`${assetUrl(second)}?v=1`);
    expect(secondRes.status).toBe(200);
    expect(await secondRes.text()).toBe("second-body");

    expect((await counts(started)).gets).toEqual([`assets/${first}`, `assets/${second}`]);
  });

  it("answers HEAD with headers only, spending one get and no head", async () => {
    const started = await startWorker();
    const filename = "clip-1700000000000.mp4";
    const key = `assets/${filename}`;
    const text = "head-body";
    await seed(started, key, text, "video/mp4");
    await resetCounts(started);

    const res = await started.dispatchFetch(assetUrl(filename), { method: "HEAD" });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(res.headers.get("etag")).toMatch(/^".+"$/);
    expect(res.headers.get("cache-control")).toBe(PUBLIC_CACHE_CONTROL);
    expectSecurityHeaders(res);
    expect(res.headers.get("content-length")).toBe(String(text.length));
    expect(await res.text()).toBe("");
    expect(await counts(started)).toEqual({ gets: [key], heads: [] });

    const again = await started.dispatchFetch(assetUrl(filename), { method: "HEAD" });
    expect(again.status).toBe(200);
    expectSecurityHeaders(again);
    expect(await again.text()).toBe("");
    expect(await counts(started)).toEqual({ gets: [key], heads: [] });
  });

  it("answers Range requests with 206, Content-Range and one read per request", async () => {
    const started = await startWorker();
    const filename = "clip-1700000000000.mp4";
    const key = `assets/${filename}`;
    const text = "0123456789ABCDEF0123456789ABCDEF";
    await seed(started, key, text, "video/mp4");
    await resetCounts(started);

    const ranged = await started.dispatchFetch(assetUrl(filename), {
      headers: { Range: "bytes=4-9" },
    });
    expect(ranged.status).toBe(206);
    expectSecurityHeaders(ranged);
    expect(ranged.headers.get("content-range")).toBe(`bytes 4-9/${text.length}`);
    expect(ranged.headers.get("content-length")).toBe("6");
    expect(await ranged.text()).toBe(text.slice(4, 10));
    expect((await counts(started)).gets).toEqual([key]);

    const openEnded = await started.dispatchFetch(assetUrl(filename), {
      headers: { Range: "bytes=10-" },
    });
    expect(openEnded.status).toBe(206);
    expect(openEnded.headers.get("content-range")).toBe(
      `bytes 10-${text.length - 1}/${text.length}`,
    );
    expect(await openEnded.text()).toBe(text.slice(10));

    const suffix = await started.dispatchFetch(assetUrl(filename), {
      headers: { Range: "bytes=-4" },
    });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe(
      `bytes ${text.length - 4}-${text.length - 1}/${text.length}`,
    );
    expect(await suffix.text()).toBe(text.slice(-4));
    expect((await counts(started)).gets).toHaveLength(3);

    // A full GET caches the body, after which the same range is answered
    // from the cache with no bucket read at all.
    const full = await started.dispatchFetch(assetUrl(filename));
    expect(full.status).toBe(200);
    expect(await full.text()).toBe(text);
    await resetCounts(started);

    const fromCache = await started.dispatchFetch(assetUrl(filename), {
      headers: { Range: "bytes=4-9" },
    });
    expect(fromCache.status).toBe(206);
    expectSecurityHeaders(fromCache);
    expect(fromCache.headers.get("content-range")).toBe(`bytes 4-9/${text.length}`);
    expect(await fromCache.text()).toBe(text.slice(4, 10));
    expect(await counts(started)).toEqual({ gets: [], heads: [] });
  });

  it("answers every form of a single range alike from the bucket and from the cache", async () => {
    const started = await startWorker();
    const text = "0123456789ABCDEF";
    const url = assetUrl("clip-1700000000000.mp4");
    await seed(started, "assets/clip-1700000000000.mp4", text, "video/mp4");
    const cases: Array<[range: string, start: number, end: number]> = [
      ["bytes=0-0", 0, 0],
      ["bytes=15-15", 15, 15],
      ["bytes=3-3", 3, 3],
      ["bytes=0-", 0, 15],
      ["bytes=12-99", 12, 15],
      ["bytes=-1", 15, 15],
      ["BYTES=4-9", 4, 9],
    ];

    async function expectRanges(source: "bucket" | "cache") {
      for (const [range, start, end] of cases) {
        for (const method of ["GET", "HEAD"]) {
          const label = `${method} ${range} from the ${source}`;
          const res = await started.dispatchFetch(url, { method, headers: { Range: range } });

          expect(res.status, label).toBe(206);
          expect(res.headers.get("accept-ranges"), label).toBe("bytes");
          expect(res.headers.get("content-range"), label).toBe(`bytes ${start}-${end}/16`);
          // workerd sends the span cut from the cached stream chunked, so without a length.
          if (source === "bucket" || method === "HEAD") {
            expect(res.headers.get("content-length"), label).toBe(String(end - start + 1));
          }
          expect(await res.text(), label).toBe(method === "HEAD" ? "" : text.slice(start, end + 1));
        }
      }
    }

    await expectRanges("bucket");
    await (await started.dispatchFetch(url)).text();
    await resetCounts(started);
    await expectRanges("cache");
    expect((await counts(started)).gets).toEqual([]);
  });

  it("serves the whole file for a Range header it cannot use", async () => {
    const started = await startWorker();
    const filename = "clip-1700000000000.mp4";
    await seed(started, `assets/${filename}`, "0123456789", "video/mp4");

    for (const range of ["bytes=-", "bytes=9-1", "bytes=-0", "bytes=0-1,3-4", "items=0-1"]) {
      const res = await started.dispatchFetch(assetUrl(filename), { headers: { Range: range } });

      expect(res.status, range).toBe(200);
      expect(res.headers.get("accept-ranges"), range).toBe("bytes");
      expect(await res.text(), range).toBe("0123456789");
    }
  });

  it("cuts a range out of a large cached video that arrives in many chunks", async () => {
    const started = await startWorker();
    const filename = "long-1700000000000.mp4";
    const text = Array.from({ length: 40_000 }, (_, i) => String(i).padStart(6, "0")).join("");
    await seed(started, `assets/${filename}`, text, "video/mp4");
    await (await started.dispatchFetch(assetUrl(filename))).text();

    for (const [start, end] of [
      [0, 9],
      [100_003, 180_007],
      [239_990, 239_999],
    ] as const) {
      const res = await started.dispatchFetch(assetUrl(filename), {
        headers: { Range: `bytes=${start}-${end}` },
      });

      expect(res.status).toBe(206);
      expect((await res.text()) === text.slice(start, end + 1), `${start}-${end}`).toBe(true);
    }
  });

  it("answers a Range from a cached entry that does not say its length", async () => {
    const started = await startWorker();
    const url = assetUrl("clip-1700000000000.mp4");
    await started.dispatchFetch("http://localhost/__cache-without-length", {
      method: "POST",
      body: JSON.stringify({ url, text: "0123456789" }),
    });
    await resetCounts(started);

    const ranged = await started.dispatchFetch(url, { headers: { Range: "bytes=2-4" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(ranged.headers.get("content-length")).toBe("3");
    expect(await ranged.text()).toBe("234");

    const head = await started.dispatchFetch(url, {
      method: "HEAD",
      headers: { Range: "bytes=2-4" },
    });
    expect(head.status).toBe(206);
    expect(await head.text()).toBe("");

    const outside = await started.dispatchFetch(url, { headers: { Range: "bytes=10-" } });
    expect(outside.status).toBe(416);
    expect(outside.headers.get("content-range")).toBe("bytes */10");
    expect((await counts(started)).gets).toEqual([]);
  });

  it("takes the content type from the extension only when the object has none", async () => {
    const started = await startWorker();
    const types: Record<string, string | null> = {
      "a.avif": "image/avif",
      "a.gif": "image/gif",
      "a.jpeg": "image/jpeg",
      "a.jpg": "image/jpeg",
      "a.mp4": "video/mp4",
      "a.png": "image/png",
      "a.svg": "image/svg+xml",
      "a.webm": "video/webm",
      "a.webp": "image/webp",
      "photo.v2.PNG": "image/png",
      "a.bin": null,
      webp: null,
    };

    for (const [filename, contentType] of Object.entries(types)) {
      await seed(started, `assets/${filename}`, "body");
      const res = await started.dispatchFetch(assetUrl(filename));

      expect(res.headers.get("content-type"), filename).toBe(contentType);
    }

    await seed(started, "assets/stored.png", "body", "image/webp");
    const stored = await started.dispatchFetch(assetUrl("stored.png"));
    expect(stored.headers.get("content-type")).toBe("image/webp");
  });

  it("answers an out-of-range Range on a cache miss with 416 and at most one read per request", async () => {
    const started = await startWorker();
    const filename = "clip-1700000000000.mp4";
    const key = `assets/${filename}`;
    const text = "0123456789ABCDEF0123456789ABCDEF";
    await seed(started, key, text, "video/mp4");
    await resetCounts(started);

    // The ranged get itself fails on workerd for a range starting at or
    // past the end, so the total is unknown within the one allowed read
    // and the completion is left open.
    for (const range of ["bytes=999999-", "bytes=32-41"]) {
      const res = await started.dispatchFetch(assetUrl(filename), {
        headers: { Range: range },
      });
      expect(res.status, range).toBe(416);
      expect(res.headers.get("content-range"), range).toBe("bytes */*");
      expect(await res.text(), range).toBe("");
    }
    expect((await counts(started)).gets).toEqual([key, key]);

    // A suffix larger than the object is not out of range: the whole
    // object is the requested span.
    const suffix = await started.dispatchFetch(assetUrl(filename), {
      headers: { Range: "bytes=-9999" },
    });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe(`bytes 0-${text.length - 1}/${text.length}`);
    expect(await suffix.text()).toBe(text);
    expect((await counts(started)).gets).toEqual([key, key, key]);
  });

  it("answers an out-of-range Range from the cache with 416 carrying the total and no bucket read", async () => {
    const started = await startWorker();
    const filename = "clip-1700000000000.mp4";
    const key = `assets/${filename}`;
    const text = "0123456789ABCDEF0123456789ABCDEF";
    await seed(started, key, text, "video/mp4");

    const full = await started.dispatchFetch(assetUrl(filename));
    expect(full.status).toBe(200);
    expect(await full.text()).toBe(text);
    await resetCounts(started);

    for (const range of ["bytes=999999-", "bytes=32-41"]) {
      const res = await started.dispatchFetch(assetUrl(filename), {
        headers: { Range: range },
      });
      expect(res.status, range).toBe(416);
      expect(res.headers.get("content-range"), range).toBe(`bytes */${text.length}`);
      expect(await res.text(), range).toBe("");
    }
    expect(await counts(started)).toEqual({ gets: [], heads: [] });

    const suffix = await started.dispatchFetch(assetUrl(filename), {
      headers: { Range: "bytes=-9999" },
    });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe(`bytes 0-${text.length - 1}/${text.length}`);
    expect(await suffix.text()).toBe(text);
    expect(await counts(started)).toEqual({ gets: [], heads: [] });
  });

  it("answers a Range on a zero-byte object with 416, never a 206 with an empty span", async () => {
    const started = await startWorker();
    const filename = "empty-1700000000000.mp4";
    const key = `assets/${filename}`;
    await seed(started, key, "", "video/mp4");
    await resetCounts(started);

    const res = await started.dispatchFetch(assetUrl(filename), {
      headers: { Range: "bytes=0-0" },
    });

    expect(res.status).toBe(416);
    // workerd throws a ranged get on an empty object, so the total is
    // unknown within the one allowed read and left open (ADR-084); what
    // matters here is that no 206 with an empty span is invented.
    expect(res.headers.get("content-range")).toBe("bytes */*");
    expect(await res.text()).toBe("");
    expect((await counts(started)).gets).toEqual([key]);
  });

  it("keeps the edge copy for one day while every client answer stays immutable for a year (ADR-108)", async () => {
    const started = await startWorker();

    for (const method of ["GET", "HEAD"]) {
      const filename = `edge-${method.toLowerCase()}-1700000000000.webp`;
      await seed(started, `assets/${filename}`, "0123456789", "image/webp");
      const first = await started.dispatchFetch(assetUrl(filename), { method });
      await first.text();

      const entry = await started.dispatchFetch(
        `http://localhost/__cached?url=${encodeURIComponent(assetUrl(filename))}`,
      );
      expect(await entry.json(), method).toEqual({ cacheControl: "public, max-age=86400" });

      const hits = [{}, { method: "HEAD" }, { headers: { Range: "bytes=2-4" } }];
      for (const init of hits) {
        const hit = await started.dispatchFetch(assetUrl(filename), init);
        expect(hit.headers.get("cache-control"), method).toBe(PUBLIC_CACHE_CONTROL);
        await hit.text();
      }
    }
  });

  it("caches a missing key as 404 for 60 seconds without re-reading the bucket", async () => {
    const started = await startWorker();
    const filename = "missing-1700000000000.webp";
    const key = `assets/${filename}`;
    await resetCounts(started);

    const first = await started.dispatchFetch(assetUrl(filename));
    expect(first.status).toBe(404);
    expect(first.headers.get("cache-control")).toContain("max-age=60");
    expect((await counts(started)).gets).toEqual([key]);

    const second = await started.dispatchFetch(assetUrl(filename));
    expect(second.status).toBe(404);
    expect(second.headers.get("cache-control")).toContain("max-age=60");
    expect((await counts(started)).gets).toEqual([key]);

    const ranged = await started.dispatchFetch(assetUrl(filename), {
      headers: { Range: "bytes=0-1" },
    });
    expect(ranged.status).toBe(404);
    expect((await counts(started)).gets).toEqual([key]);
  });

  it("refuses other paths, traversal, undecodable names and other methods without reading the bucket", async () => {
    const started = await startWorker();
    const filename = "photo-1700000000000.webp";
    await seed(started, `assets/${filename}`, "body", "image/webp");
    await resetCounts(started);

    const notFound = [
      "http://localhost/other/photo.webp",
      "http://localhost/assets/",
      "http://localhost/assets/sub/photo.webp",
      "http://localhost/assets/%2e%2e%2fsecret.webp",
      "http://localhost/assets/%2E%2E%5Csecret.webp",
      "http://localhost/assets/%ZZ.webp",
      "http://localhost/assets/%E3%81.webp",
    ];
    for (const url of notFound) {
      const res = await started.dispatchFetch(url);
      expect(res.status, url).toBe(404);
    }

    const posted = await started.dispatchFetch(assetUrl(filename), { method: "POST" });
    expect(posted.status).toBe(405);
    expect(posted.headers.get("allow")).toBe("GET, HEAD");

    expect(await counts(started)).toEqual({ gets: [], heads: [] });
  });
});
