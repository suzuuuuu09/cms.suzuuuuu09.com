import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { build } from "vite-plus";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { webpBytes } from "./fake-asset-bucket";

const NOW = 1_700_000_000_000;
const ARTICLE_ID = "blog/local.md";
const EXPECTED_KEY = `assets/local-post-${NOW}.webp`;
const BODY = webpBytes("local image");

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
        entry: resolve(import.meta.dirname, "asset-upload.worker.ts"),
        formats: ["es"],
      },
      rolldownOptions: { external: ["cloudflare:workers"] },
    },
  });
  const [bundle] = Array.isArray(output) ? output : [output];
  if (!bundle || !("output" in bundle)) {
    throw new Error("The upload worker was not bundled.");
  }
  script = bundle.output[0].code;
});

beforeEach(() => {
  storageDir = mkdtempSync(join(tmpdir(), "asset-upload-"));
});

afterEach(async () => {
  await worker?.dispose();
  worker = undefined;
  rmSync(storageDir, { recursive: true, force: true });
});

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return crypto.subtle
    .digest("SHA-256", bytes as BufferSource)
    .then((digest) =>
      [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""),
    );
}

async function startWorker() {
  await worker?.dispose();
  const started = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: "2026-02-24",
      r2Buckets: { BUCKET: "asset-upload-test" },
      resourcePersistencePath: storageDir,
    }),
  );
  worker = started;
  return started;
}

function uploadTo(
  started: Miniflare,
  idempotencyKey: string,
  body: Uint8Array<ArrayBuffer> = BODY,
) {
  return started.dispatchFetch(
    `http://localhost/upload?articleId=${encodeURIComponent(ARTICLE_ID)}`,
    {
      method: "POST",
      headers: { "content-type": "image/webp", "idempotency-key": idempotencyKey },
      body,
    },
  );
}

async function inspect(started: Miniflare, key: string) {
  const res = await started.dispatchFetch(
    `http://localhost/inspect?key=${encodeURIComponent(key)}`,
  );
  return (await res.json()) as {
    exists: boolean;
    customMetadata: Record<string, string> | null;
    text: string | null;
  };
}

describe("uploading through a local workerd bucket binding (ADR-068)", () => {
  it("stores the body and record with working create-only conditions, and replays without reserving", async () => {
    const started = await startWorker();

    const created = await uploadTo(started, "local-upload-1");
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ key: EXPECTED_KEY, created: true });
    expect(created.headers.get("x-reserve-calls")).toBe("1");

    const body = await inspect(started, EXPECTED_KEY);
    expect(body.exists).toBe(true);
    expect(body.customMetadata).toEqual({ sha256: await sha256Hex(BODY) });
    expect(body.text).toBe(new TextDecoder().decode(BODY));

    const recordKey = `idempotency/assets/${await sha256Hex(new TextEncoder().encode("local-upload-1"))}.json`;
    const record = await inspect(started, recordKey);
    expect(JSON.parse(record.text ?? "{}")).toEqual({
      inputSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      assetKey: EXPECTED_KEY,
    });

    const replay = await uploadTo(started, "local-upload-1");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ key: EXPECTED_KEY, created: false });
    expect(replay.headers.get("x-reserve-calls")).toBe("1");
  });

  it("reads a stored body back through the downloader with its content type and etag (ADR-069)", async () => {
    const started = await startWorker();
    const created = await uploadTo(started, "local-download-1");
    expect(created.status).toBe(201);

    const res = await started.dispatchFetch(
      `http://localhost/download?key=${encodeURIComponent(EXPECTED_KEY)}`,
    );
    expect(res.status).toBe(200);
    const downloaded = (await res.json()) as {
      contentType: string;
      etag: string | null;
      text: string;
    };
    expect(downloaded.contentType).toBe("image/webp");
    expect(downloaded.etag).toMatch(/^".*"$/);
    expect(downloaded.text).toBe(new TextDecoder().decode(BODY));

    const missing = await started.dispatchFetch(
      `http://localhost/download?key=${encodeURIComponent("assets/never-stored-1700000000000.webp")}`,
    );
    expect(missing.status).toBe(404);

    const record = await started.dispatchFetch(
      `http://localhost/download?key=${encodeURIComponent(`idempotency/assets/${"a".repeat(64)}.json`)}`,
    );
    expect(record.status).toBe(400);
  });

  it("does not overwrite a body already stored under the generated key", async () => {
    const started = await startWorker();
    const existing = webpBytes("already here");
    await started.dispatchFetch("http://localhost/seed", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        key: EXPECTED_KEY,
        text: new TextDecoder().decode(existing),
        sha256: await sha256Hex(existing),
      }),
    });

    const res = await uploadTo(started, "local-upload-2");

    expect(res.status).toBe(409);
    const body = await inspect(started, EXPECTED_KEY);
    expect(body.text).toBe(new TextDecoder().decode(existing));
  });
});
