import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { convertV4MiniflareOptions, Miniflare, Response as WorkerResponse } from "miniflare";
import { build } from "vite-plus";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import type { R2Write, ReservationResult } from "@/server/r2/write-ledger";

const HALF_THE_LIMIT = { bytes: 4_000_000_000, classAOperations: 1 };
const CREDENTIALS = { R2_USAGE_ACCOUNT_ID: "account", R2_USAGE_API_TOKEN: "token" };

const EMPTY_BUCKET = {
  data: {
    viewer: {
      accounts: [{ storage: [{ max: { payloadSize: 0, metadataSize: 0 } }], operations: [] }],
    },
  },
  errors: null,
};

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
        entry: resolve(import.meta.dirname, "r2-write-coordinator.worker.ts"),
        formats: ["es"],
      },
      rolldownOptions: { external: ["cloudflare:workers"] },
    },
  });
  const [bundle] = Array.isArray(output) ? output : [output];
  if (!bundle || !("output" in bundle)) {
    throw new Error("The coordinator was not bundled.");
  }
  script = bundle.output[0].code;
});

beforeEach(() => {
  storageDir = mkdtempSync(join(tmpdir(), "r2-write-coordinator-"));
});

afterEach(async () => {
  await worker?.dispose();
  worker = undefined;
  rmSync(storageDir, { recursive: true, force: true });
});

async function startWorker(
  bindings: Record<string, string> = CREDENTIALS,
  usageStatus = 200,
): Promise<(write: R2Write) => Promise<ReservationResult>> {
  await worker?.dispose();
  const started = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: "2026-02-24",
      bindings,
      durableObjects: { COORDINATOR: { className: "WriteCoordinatorObject", useSQLite: true } },
      resourcePersistencePath: storageDir,
      outboundService: () => WorkerResponse.json(EMPTY_BUCKET, { status: usageStatus }),
    }),
  );
  worker = started;

  return async (write) => {
    const response = await started.dispatchFetch("http://localhost/", {
      method: "POST",
      body: JSON.stringify(write),
    });
    return (await response.json()) as ReservationResult;
  };
}

describe("R2 write coordinator on workerd", () => {
  it("judges concurrent reservations one at a time", async () => {
    const reserve = await startWorker();

    const results = await Promise.all(Array.from({ length: 5 }, () => reserve(HALF_THE_LIMIT)));

    expect(results.filter((result) => result.ok)).toHaveLength(2);
  });

  it("still counts earlier reservations after the Worker restarts", async () => {
    const reserve = await startWorker();
    await reserve(HALF_THE_LIMIT);
    await reserve(HALF_THE_LIMIT);

    const reserveAfterRestart = await startWorker();

    expect(await reserveAfterRestart(HALF_THE_LIMIT)).toEqual({
      ok: false,
      reason: "storage-limit",
    });
  });

  it("refuses every write while usage cannot be read", async () => {
    const refused = { ok: false, reason: "usage-unavailable" };

    const reserveDuringOutage = await startWorker(CREDENTIALS, 500);
    expect(await reserveDuringOutage(HALF_THE_LIMIT)).toEqual(refused);

    const reserveWithoutCredentials = await startWorker({});
    expect(await reserveWithoutCredentials(HALF_THE_LIMIT)).toEqual(refused);
  });
});
