import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { convertV4MiniflareOptions, Miniflare, Response as WorkerResponse } from "miniflare";
import { build } from "vite-plus";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  nextPublicCopySweepAt,
  type ProtectResult,
  type SweepClaim,
  type SweepResult,
} from "@/server/r2/public-copies";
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

const SCHEMA_STATEMENTS = readFileSync(resolve(import.meta.dirname, "../sql/d1-schema.sql"), "utf8")
  .split(";")
  .map((statement) => statement.trim())
  .filter((statement) => statement.length > 0);

const GITHUB_ENV = {
  GITHUB_APP_ID: "12345",
  GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
  GITHUB_CONTENT_OWNER: "owner",
  GITHUB_CONTENT_REPO: "repo",
};

async function answerAsEmptyGitHub(request: { url: string; text(): Promise<string> }) {
  const { pathname } = new URL(request.url);
  if (pathname.endsWith("/installation")) {
    return { id: 1 };
  }
  if (pathname.endsWith("/access_tokens")) {
    return { token: "token", expires_at: "2099-01-01T00:00:00Z" };
  }
  if (pathname.includes("/git/matching-refs/")) {
    return [];
  }
  if (pathname.includes("/git/trees") || pathname.includes("/git/commits")) {
    return { sha: "b", tree: { sha: "b" } };
  }
  const body = await request.text();
  if (body.includes("updateRefs")) {
    return { data: { updateRefs: { clientMutationId: null } } };
  }
  if (body.includes("{ id }")) {
    return { data: { repository: { id: "repository" } } };
  }
  return body.includes("refs/heads/main")
    ? {
        data: {
          repository: { ref: { target: { oid: "a", committedDate: "2026-01-01T00:00:00Z" } } },
        },
      }
    : { data: { repository: { blog: { entries: [] }, product: { entries: [] } } } };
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
        entry: resolve(import.meta.dirname, "r2-write-coordinator.worker.ts"),
        formats: ["es"],
      },
      rolldownOptions: {
        external: ["cloudflare:workers"],
        // Miniflare is given a single script, so the lazily loaded sweep must be inside it.
        output: { codeSplitting: false },
      },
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
  options: {
    withD1?: boolean;
    applySchema?: boolean;
    isGitHubDown?: (request: { method: string; path: string }) => boolean;
  } = {},
) {
  const { withD1 = true, applySchema = withD1, isGitHubDown = () => false } = options;
  await worker?.dispose();
  let outboundCalls = 0;
  let backupUpdates = 0;
  const started = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: "2026-02-24",
      bindings,
      durableObjects: { COORDINATOR: { className: "TestWriteCoordinator", useSQLite: true } },
      r2Buckets: ["DRAFT_ASSETS", "PUBLIC_ASSETS"],
      ...(withD1 ? { d1Databases: { DRAFTS_DB: "drafts-test" } } : {}),
      resourcePersistencePath: storageDir,
      outboundService: async (request) => {
        outboundCalls += 1;
        const { pathname } = new URL(request.url);
        if (pathname !== "/client/v4/graphql") {
          if (isGitHubDown({ method: request.method, path: pathname })) {
            return new WorkerResponse(null, { status: 503 });
          }
          if (pathname.endsWith("/git/ref/heads/backup/d1")) {
            return new WorkerResponse(null, { status: 404 });
          }
          if ((await request.clone().text()).includes("refs/heads/backup/d1")) {
            backupUpdates += 1;
          }
          return WorkerResponse.json(await answerAsEmptyGitHub(request));
        }
        return WorkerResponse.json(EMPTY_BUCKET, { status: usageStatus });
      },
    }),
  );
  worker = started;

  if (withD1 && applySchema) {
    const db = await started.getD1Database("DRAFTS_DB");
    const existing = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'store_state'")
      .first();
    if (!existing) {
      await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
    }
  }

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
        | { action: "finishSweep"; results: SweepResult[] }
        | { action: "nextAlarmAt" }
        | { action: "countFinishedAlarms" }
        | { action: "runAlarmSoon" }
        | { action: "markUnusedSince"; key: string; unusedSince: number },
    ): Promise<T> => {
      const response = await started.dispatchFetch("http://localhost/public-copies", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      return (await response.json()) as T;
    },
    publicBucket: () => started.getR2Bucket("PUBLIC_ASSETS"),
    draftsDb: () => started.getD1Database("DRAFTS_DB"),
    outboundCalls: () => outboundCalls,
    backupUpdates: () => backupUpdates,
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

describe("the daily public copy sweep on workerd (ADR-110)", () => {
  type Client = Awaited<ReturnType<typeof startObservedWorker>>;
  const key = "assets/unused-1.webp";
  const nextAlarmAt = (client: Client) =>
    client.publicCopies<number | null>({ action: "nextAlarmAt" });

  async function waitForAlarms(client: Client, count: number) {
    await vi.waitFor(
      async () => {
        expect(await client.publicCopies<number>({ action: "countFinishedAlarms" })).toBe(count);
      },
      { timeout: 15_000, interval: 50 },
    );
  }

  const BACKUP_TEST_TIMEOUT_MS = 30_000;

  async function waitForSweep(client: Client) {
    await waitForAlarms(client, 1);
    const backupAt = await nextAlarmAt(client);
    expect(backupAt).toBeGreaterThan(Date.now());
    expect(backupAt).toBeLessThanOrEqual(Date.now() + 10 * 60 * 1000);
  }

  async function runBackupAfterSweep(client: Client) {
    await waitForSweep(client);
    await client.publicCopies({ action: "runAlarmSoon" });
    await waitForAlarms(client, 2);
    expect(await nextAlarmAt(client)).toBe(nextPublicCopySweepAt(Date.now()));
  }

  async function keepDraftInD1(client: Client, mode: string) {
    const db = await client.draftsDb();
    await db.batch([
      db.prepare(
        `INSERT INTO versions (id, article_id, lifecycle_id, text, actor, created_at)
VALUES ('${"a".repeat(40)}', 'blog/draft.md', '20270102T000000Z-abc123', 'body', 'web', '2027-01-02T00:00:00.000Z')`,
      ),
      db.prepare(
        `INSERT INTO drafts (article_id, revision, text, lifecycle_id, updated_at, updated_by)
VALUES ('blog/draft.md', 'v1:d:${"a".repeat(40)}', 'body', '20270102T000000Z-abc123', '2027-01-02T00:00:00.000Z', 'web')`,
      ),
      db.prepare("UPDATE store_state SET mode = ? WHERE id = 1").bind(mode),
    ]);
  }

  async function trackUnusedCopy(client: Client) {
    const bucket = await client.publicBucket();
    await bucket.put(key, "body", { customMetadata: { sha256: "a".repeat(64) } });
    await client.publicCopies({ action: "track", key });
    await client.publicCopies({
      action: "markUnusedSince",
      key,
      unusedSince: Date.now() - 2 * 24 * 60 * 60 * 1000,
    });
    return bucket;
  }

  it("is scheduled for 04:00 JST as soon as the coordinator is first used", async () => {
    const client = await startObservedWorker();

    expect(await nextAlarmAt(client)).toBe(nextPublicCopySweepAt(Date.now()));
  });

  it("deletes a copy that stayed unused, then waits for the next day", async () => {
    const client = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV });
    const bucket = await trackUnusedCopy(client);

    await client.publicCopies({ action: "runAlarmSoon" });

    await vi.waitFor(async () => expect(await bucket.head(key)).toBeNull(), { timeout: 5000 });
    await waitForSweep(client);
  });

  it("still runs a sweep that came due while the coordinator was stopped", async () => {
    const before = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV });
    await trackUnusedCopy(before);
    await before.publicCopies({ action: "runAlarmSoon" });

    const client = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV }, 200, {
      applySchema: false,
    });
    const bucket = await client.publicBucket();
    await nextAlarmAt(client);

    await vi.waitFor(async () => expect(await bucket.head(key)).toBeNull(), { timeout: 5000 });
    await waitForSweep(client);
  });

  it("keeps the last copy referenced only by a D1 draft when mode is d1", async () => {
    const client = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV });
    const db = await client.draftsDb();
    await db.prepare("UPDATE store_state SET mode = 'd1' WHERE id = 1").run();
    await db
      .prepare(
        `INSERT INTO drafts (article_id, revision, text, lifecycle_id, updated_at, updated_by)
VALUES ('blog/draft.md', 'v1:d:${"a".repeat(40)}', '![[${key}]]\n', '20270102T000000Z-abc123', '2027-01-02T00:00:00.000Z', 'web')`,
      )
      .run();
    const bucket = await trackUnusedCopy(client);

    await client.publicCopies({ action: "runAlarmSoon" });

    await waitForSweep(client);
    expect(await bucket.head(key)).not.toBeNull();
  });

  it("deletes a copy that stayed unused when mode is d1", async () => {
    const client = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV });
    const db = await client.draftsDb();
    await db.prepare("UPDATE store_state SET mode = 'd1' WHERE id = 1").run();
    const bucket = await trackUnusedCopy(client);

    await client.publicCopies({ action: "runAlarmSoon" });

    await waitForSweep(client);
    expect(await bucket.head(key)).toBeNull();
  });

  it("stays scheduled and deletes nothing when mode is frozen", async () => {
    const client = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV });
    const db = await client.draftsDb();
    await db.prepare("UPDATE store_state SET mode = 'frozen' WHERE id = 1").run();
    const bucket = await trackUnusedCopy(client);

    await client.publicCopies({ action: "runAlarmSoon" });

    await waitForSweep(client);
    expect(await bucket.head(key)).not.toBeNull();
  });

  it("stays scheduled and deletes nothing when store_state table or row is missing", async () => {
    const withoutTable = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV }, 200, {
      applySchema: false,
    });
    const bucketNoTable = await trackUnusedCopy(withoutTable);
    await withoutTable.publicCopies({ action: "runAlarmSoon" });
    await waitForSweep(withoutTable);
    expect(await bucketNoTable.head(key)).not.toBeNull();
    await runBackupAfterSweep(withoutTable);

    const withoutRow = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV });
    const db = await withoutRow.draftsDb();
    await db.prepare("DELETE FROM store_state").run();
    const bucketNoRow = await trackUnusedCopy(withoutRow);
    await withoutRow.publicCopies({ action: "runAlarmSoon" });
    await waitForSweep(withoutRow);
    expect(await bucketNoRow.head(key)).not.toBeNull();
  });

  it("stays scheduled and deletes nothing when DRAFTS_DB binding is absent", async () => {
    const client = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV }, 200, {
      withD1: false,
    });
    const bucket = await trackUnusedCopy(client);

    await client.publicCopies({ action: "runAlarmSoon" });

    await waitForSweep(client);
    expect(await bucket.head(key)).not.toBeNull();
  });

  it("stays scheduled and deletes nothing when a sweep fails", async () => {
    const client = await startObservedWorker();
    const bucket = await trackUnusedCopy(client);

    await client.publicCopies({ action: "runAlarmSoon" });

    await waitForSweep(client);
    expect(await bucket.head(key)).not.toBeNull();
  });

  it(
    "backs up D1 after the sweep, then waits for the next day (ADR-125)",
    async () => {
      const client = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV });
      await keepDraftInD1(client, "d1");

      await client.publicCopies({ action: "runAlarmSoon" });
      await runBackupAfterSweep(client);

      expect(client.backupUpdates()).toBe(1);
    },
    BACKUP_TEST_TIMEOUT_MS,
  );

  it(
    "still backs up D1 when the sweep fails",
    async () => {
      let isSweeping = true;
      const client = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV }, 200, {
        isGitHubDown: ({ path }) => path === "/graphql" && isSweeping,
      });
      await keepDraftInD1(client, "d1");
      const bucket = await trackUnusedCopy(client);

      await client.publicCopies({ action: "runAlarmSoon" });
      await waitForSweep(client);
      expect(await bucket.head(key)).not.toBeNull();
      isSweeping = false;
      await runBackupAfterSweep(client);

      expect(client.backupUpdates()).toBe(1);
    },
    BACKUP_TEST_TIMEOUT_MS,
  );

  it(
    "still sweeps the next day when the backup fails",
    async () => {
      const client = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV }, 200, {
        isGitHubDown: ({ path }) => path.endsWith("/git/trees"),
      });
      await keepDraftInD1(client, "d1");
      await client.publicCopies({ action: "runAlarmSoon" });
      await runBackupAfterSweep(client);
      expect(client.backupUpdates()).toBe(0);

      const bucket = await trackUnusedCopy(client);
      await client.publicCopies({ action: "runAlarmSoon" });
      await waitForAlarms(client, 3);

      expect(await bucket.head(key)).toBeNull();
    },
    BACKUP_TEST_TIMEOUT_MS,
  );

  it.each(["github", "frozen"])(
    "asks GitHub for nothing at backup time in %s mode",
    async (mode) => {
      const client = await startObservedWorker({ ...CREDENTIALS, ...GITHUB_ENV });
      await keepDraftInD1(client, mode);
      await client.publicCopies({ action: "runAlarmSoon" });
      await waitForSweep(client);
      const callsBeforeBackup = client.outboundCalls();

      await runBackupAfterSweep(client);

      expect(client.outboundCalls()).toBe(callsBeforeBackup);
    },
  );
});

describe("the time of the next sweep", () => {
  it.each([
    ["2026-12-22T18:59:59.999Z", "2026-12-22T19:00:00.000Z"],
    ["2026-12-22T19:00:00.000Z", "2026-12-23T19:00:00.000Z"],
    ["2026-12-31T23:00:00.000Z", "2027-01-01T19:00:00.000Z"],
  ])("after %s is %s", (now, next) => {
    expect(new Date(nextPublicCopySweepAt(Date.parse(now))).toISOString()).toBe(next);
  });
});
