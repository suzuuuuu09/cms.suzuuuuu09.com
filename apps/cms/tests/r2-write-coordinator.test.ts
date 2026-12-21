import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { convertV4MiniflareOptions, Miniflare, Response as WorkerResponse } from "miniflare";
import { build } from "vite-plus";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import type { ProtectResult, SweepClaim, SweepResult } from "@/server/r2/public-copies";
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

function encodeWriteBody(write: R2Write): string {
  return JSON.stringify({
    bytes: Number.isNaN(write.bytes) ? "NaN" : write.bytes,
    classAOperations: Number.isNaN(write.classAOperations) ? "NaN" : write.classAOperations,
  });
}

async function startObservedWorker(
  bindings: Record<string, string> = CREDENTIALS,
  usageStatus = 200,
) {
  await worker?.dispose();
  let outboundCalls = 0;
  const started = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: "2026-02-24",
      bindings,
      durableObjects: { COORDINATOR: { className: "WriteCoordinatorObject", useSQLite: true } },
      resourcePersistencePath: storageDir,
      outboundService: () => {
        outboundCalls += 1;
        return WorkerResponse.json(EMPTY_BUCKET, { status: usageStatus });
      },
    }),
  );
  worker = started;

  return {
    send: async (write: R2Write) =>
      started.dispatchFetch("http://localhost/", {
        method: "POST",
        body: encodeWriteBody(write),
      }),
    publicCopies: async <T>(
      payload:
        | { action: "protect"; keys: string[] }
        | { action: "track"; key: string }
        | { action: "beginSweep"; limit: number }
        | { action: "finishSweep"; results: SweepResult[] },
    ): Promise<T> => {
      const response = await started.dispatchFetch("http://localhost/public-copies", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      return (await response.json()) as T;
    },
    outboundCalls: () => outboundCalls,
  };
}

async function startWorker(
  bindings: Record<string, string> = CREDENTIALS,
  usageStatus = 200,
): Promise<(write: R2Write) => Promise<ReservationResult>> {
  const { send } = await startObservedWorker(bindings, usageStatus);
  return async (write) => {
    const response = await send(write);
    return (await response.json()) as ReservationResult;
  };
}

describe("R2 write coordinator on workerd", () => {
  it("judges concurrent reservations one at a time", async () => {
    const reserve = await startWorker();

    const results = await Promise.all(Array.from({ length: 5 }, () => reserve(HALF_THE_LIMIT)));

    expect(results.filter((result) => result.ok)).toHaveLength(2);
    // Each accepted reservation carries the id its bytes can later be released by (ADR-096).
    const reservationIds = results.flatMap((result) => (result.ok ? [result.reservationId] : []));
    expect(reservationIds.every((id) => Number.isSafeInteger(id) && id > 0)).toBe(true);
    expect(new Set(reservationIds).size).toBe(reservationIds.length);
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

  it("rejects invalid write arguments before checking credentials or querying usage", async () => {
    const invalidWrite: R2Write = { bytes: -1, classAOperations: 1 };

    for (const [label, bindings] of [
      ["missing credentials", {}],
      ["healthy usage endpoint", CREDENTIALS],
    ] as const) {
      const client = await startObservedWorker(bindings, 200);
      const res = await client.send(invalidWrite);
      expect(res.status, label).toBe(400);
      const body = (await res.json()) as { error: { name: string; message: string } };
      expect(body.error.name, label).toBe("RangeError");
      expect(body.error.message, label).toContain("Class A");
      expect(client.outboundCalls(), label).toBe(0);
    }
  });

  it("tracks public copies across restarts via all four sweep operations", async () => {
    const key = "assets/do-copy-1.webp";
    const client = await startObservedWorker();

    await client.publicCopies({ action: "track", key });
    expect(await client.publicCopies<ProtectResult>({ action: "protect", keys: [key] })).toEqual({
      ok: true,
    });
    expect(
      await client.publicCopies<{ tracked: string[]; claims: SweepClaim[] }>({
        action: "beginSweep",
        limit: 10,
      }),
    ).toEqual({ tracked: [key], claims: [] });
    await client.publicCopies({
      action: "finishSweep",
      results: [{ key, outcome: "unused" }],
    });

    const afterRestart = await startObservedWorker();
    expect(
      await afterRestart.publicCopies<{ tracked: string[]; claims: SweepClaim[] }>({
        action: "beginSweep",
        limit: 10,
      }),
    ).toEqual({ tracked: [key], claims: [] });
    await afterRestart.publicCopies({
      action: "finishSweep",
      results: [{ key, outcome: "in-use" }],
    });
    expect(
      await afterRestart.publicCopies<ProtectResult>({
        action: "protect",
        keys: [key, "assets/untracked-1.webp"],
      }),
    ).toEqual({ ok: true });
    expect(
      await afterRestart.publicCopies<{ tracked: string[]; claims: SweepClaim[] }>({
        action: "beginSweep",
        limit: 10,
      }),
    ).toEqual({ tracked: [key], claims: [] });
  });
});
