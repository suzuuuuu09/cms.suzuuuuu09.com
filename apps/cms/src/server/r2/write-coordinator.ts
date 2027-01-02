import { DurableObject, type DurableObjectContext } from "cloudflare:workers";
import { readR2Usage } from "./usage";
import {
  assertValidR2Write,
  createWriteLedger,
  type R2Write,
  type ReservationResult,
} from "./write-ledger";
import {
  createAssetIndex,
  type AssetIndexListFilter,
  type AssetScope,
  type IndexedAsset,
} from "./asset-index";
import {
  createPublicCopies,
  nextPublicCopySweepAt,
  type ProtectResult,
  type SweepClaim,
  type SweepResult,
} from "./public-copies";

const BACKUP_DUE_KEY = "d1-backup-due";
const BACKUP_DELAY_MS = 10 * 60 * 1000;

interface CoordinatorEnv {
  R2_USAGE_ACCOUNT_ID?: string;
  R2_USAGE_API_TOKEN?: string;
}

/**
 * Every R2 write asks here first, because Cloudflare bills past the free tier
 * instead of stopping (ADR-056). A reservation is kept even when a write fails
 * or goes unreported, because it may still have reached R2; only bytes proven
 * never stored are given back (ADR-096).
 */
export class WriteCoordinatorObject extends DurableObject<CoordinatorEnv> {
  private readonly ledger = createWriteLedger(this.ctx.storage.sql);
  private readonly assetIndex = createAssetIndex(this.ctx.storage.sql, (fn) =>
    this.ctx.storage.transactionSync(fn),
  );
  // Must follow assetIndex so startup backfills existing `public` index rows (ADR-108).
  private readonly publicCopies = createPublicCopies(this.ctx.storage.sql, (fn) =>
    this.ctx.storage.transactionSync(fn),
  );

  constructor(ctx: DurableObjectContext, env: CoordinatorEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() => this.scheduleFirstSweep());
  }

  /** A throw here would block every upload and publish, so a failure waits for the next start. */
  private async scheduleFirstSweep(): Promise<void> {
    try {
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(nextPublicCopySweepAt(Date.now()));
      }
    } catch (error) {
      console.error("public-copy-sweep could not be scheduled.", error);
    }
  }

  /**
   * A Cron Trigger would block the CI deploy (ADR-110). The next run is set first
   * and a failure is not rethrown, because alarm retries stop for good after a few
   * failures. The sweep and the D1 backup take turns, so that one being stopped by a
   * Workers limit cannot take the other down with it (ADR-125).
   */
  async alarm(): Promise<void> {
    const { storage } = this.ctx;
    const isBackupDue = (await storage.get<boolean>(BACKUP_DUE_KEY)) === true;
    const now = Date.now();
    await Promise.all([
      storage.put(BACKUP_DUE_KEY, !isBackupDue),
      storage.setAlarm(isBackupDue ? nextPublicCopySweepAt(now) : now + BACKUP_DELAY_MS),
    ]);

    if (isBackupDue) {
      await this.backUpD1();
    } else {
      await this.sweepPublicCopies();
    }
  }

  private async sweepPublicCopies(): Promise<void> {
    try {
      // A static import would load the GitHub client and the YAML parser on every Worker start.
      const { runPublicCopySweep } = await import("./run-public-copy-sweep");
      await runPublicCopySweep(this.env as Record<string, unknown>, {
        beginSweep: (limit) => this.beginPublicCopySweep(limit),
        finishSweep: (results) => this.finishPublicCopySweep(results),
      });
    } catch (error) {
      console.error("public-copy-sweep did not finish; it runs again tomorrow.", error);
    }
  }

  private async backUpD1(): Promise<void> {
    try {
      const { runD1Backup } = await import("../d1/run-backup");
      await runD1Backup(this.env as Record<string, unknown>);
    } catch (error) {
      console.error("d1-backup did not finish; it runs again tomorrow.", error);
    }
  }

  async reserve(write: R2Write): Promise<ReservationResult> {
    assertValidR2Write(write);

    const { R2_USAGE_ACCOUNT_ID: accountId, R2_USAGE_API_TOKEN: apiToken } = this.env;
    if (!accountId || !apiToken) {
      console.error("R2 writes are refused: R2_USAGE_ACCOUNT_ID or R2_USAGE_API_TOKEN is missing.");
      return { ok: false, reason: "usage-unavailable" };
    }

    let usage;
    try {
      usage = await readR2Usage({ accountId, apiToken }, Date.now());
    } catch (error) {
      console.error("R2 writes are refused: usage could not be read.", error);
      return { ok: false, reason: "usage-unavailable" };
    }

    return this.ledger.reserve(write, usage, Date.now());
  }

  async releaseReservedBytes(reservationId: number): Promise<void> {
    this.ledger.releaseReservedBytes(reservationId);
  }

  async recordIndexedAsset(entry: IndexedAsset): Promise<void> {
    this.assetIndex.record(entry);
  }

  async deleteIndexedAsset(key: string, scope: AssetScope): Promise<void> {
    this.assetIndex.remove(key, scope);
  }

  async listIndexedAssets(filter: AssetIndexListFilter = {}): Promise<IndexedAsset[]> {
    return this.assetIndex.list(filter);
  }

  async replaceIndexedScopeAssets(scope: AssetScope, entries: IndexedAsset[]): Promise<void> {
    this.assetIndex.replaceScope(scope, entries);
  }

  async protectPublicCopies(keys: readonly string[]): Promise<ProtectResult> {
    return this.publicCopies.protect(keys, Date.now());
  }

  async trackPublicCopy(key: string): Promise<void> {
    this.publicCopies.track(key);
  }

  async beginPublicCopySweep(limit: number): Promise<{ tracked: string[]; claims: SweepClaim[] }> {
    return this.publicCopies.beginSweep(limit, Date.now());
  }

  async finishPublicCopySweep(results: readonly SweepResult[]): Promise<void> {
    this.publicCopies.finishSweep(results, Date.now());
  }
}
