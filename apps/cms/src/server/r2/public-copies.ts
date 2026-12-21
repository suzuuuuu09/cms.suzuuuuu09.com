import type { LedgerSql } from "./write-ledger";

// Shorter than a day, so a daily sweep that starts a little early still finds yesterday's copies due.
// Far longer than PUBLICATION_DEADLINE_MS, so no publish outlives its protection (ADR-108).
export const PUBLIC_COPY_GRACE_MS = 20 * 60 * 60 * 1000;
export const SWEEP_LEASE_MS = 10 * 60 * 1000;
// Stop issuing R2 deletes 5 minutes before lease expiry to absorb delete latency and clock skew.
export const SWEEP_DELETE_MARGIN_MS = 5 * 60 * 1000;
export const PUBLICATION_DEADLINE_MS = 10 * 60 * 1000;
// Cap each run so R2 subrequests stay inside the Workers Free limit of 50.
export const SWEEP_LIMIT = 10;

const DAY_MS = 24 * 60 * 60 * 1000;
// 19:00 UTC is 04:00 JST.
const SWEEP_TIME_OF_DAY_MS = 19 * 60 * 60 * 1000;

export function nextPublicCopySweepAt(now: number): number {
  const daysPassed = Math.floor((now - SWEEP_TIME_OF_DAY_MS) / DAY_MS);
  return (daysPassed + 1) * DAY_MS + SWEEP_TIME_OF_DAY_MS;
}

export interface SweepClaim {
  key: string;
  until: number;
}

export type SweepResult =
  | { key: string; outcome: "unused" }
  | { key: string; outcome: "in-use"; claim?: SweepClaim }
  | {
      key: string;
      outcome: "deleted" | "not-ours" | "kept-last-copy" | "failed";
      claim: SweepClaim;
    };

export type ProtectResult = { ok: true } | { ok: false; deleting: string[] };

export interface PublicCopyStore {
  protect(keys: readonly string[]): Promise<ProtectResult>;
  track(key: string): Promise<void>;
  beginSweep(limit: number): Promise<{ tracked: string[]; claims: SweepClaim[] }>;
  finishSweep(results: readonly SweepResult[]): Promise<void>;
}

interface KeyRow {
  key: string;
}

/**
 * Tracks CMS-owned public asset copies inside the write coordinator's SQLite
 * (ADR-108). Must be constructed after `createAssetIndex`, because startup
 * backfills any `public` rows already recorded in `asset_index`.
 */
export function createPublicCopies(sql: LedgerSql, transaction: (fn: () => void) => void) {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS public_copies (
       key TEXT PRIMARY KEY,
       unused_since INTEGER,
       deleting_until INTEGER
     )`,
  );
  // Rows imported from asset_index start with NULL timestamps, so at least one
  // grace window must pass before a sweep can claim them.
  sql.exec(
    `INSERT OR IGNORE INTO public_copies (key, unused_since, deleting_until)
     SELECT key, NULL, NULL FROM asset_index WHERE scope = 'public'`,
  );

  return {
    /**
     * Clears unused/expired state on already-tracked keys unless any requested
     * key holds an active sweep lease. Untracked keys are never inserted so
     * pre-existing bucket objects stay outside sweep scope.
     */
    protect(keys: readonly string[], now: number): ProtectResult {
      if (keys.length === 0) {
        return { ok: true };
      }

      let result: ProtectResult = { ok: true };
      transaction(() => {
        // One key per query, because SQLite limits the bound parameters.
        const deleting = [...new Set(keys)].filter(
          (key) =>
            sql
              .exec("SELECT key FROM public_copies WHERE key = ? AND deleting_until > ?", key, now)
              .toArray().length > 0,
        );
        if (deleting.length > 0) {
          result = { ok: false, deleting };
          return;
        }
        for (const key of keys) {
          sql.exec(
            "UPDATE public_copies SET unused_since = NULL, deleting_until = NULL WHERE key = ?",
            key,
          );
        }
      });
      return result;
    },

    /** Marks a key as tracked and in use before its copy hits the public bucket. */
    track(key: string): void {
      sql.exec(
        `INSERT INTO public_copies (key, unused_since, deleting_until)
         VALUES (?, NULL, NULL)
         ON CONFLICT(key) DO UPDATE SET
           unused_since = NULL,
           deleting_until = NULL`,
        key,
      );
    },

    /**
     * Returns all tracked keys and leases up to `limit` keys that have stayed
     * unused past the grace window, favoring keys that were never claimed before
     * so a repeatedly failing object cannot starve the rest.
     */
    beginSweep(limit: number, now: number): { tracked: string[]; claims: SweepClaim[] } {
      const clampedLimit = Math.max(0, Math.trunc(limit));
      const until = now + SWEEP_LEASE_MS;
      let tracked: string[] = [];
      let claims: SweepClaim[] = [];

      transaction(() => {
        const candidates = sql
          .exec(
            `SELECT key FROM public_copies
             WHERE unused_since <= ? AND (deleting_until IS NULL OR deleting_until <= ?)
             ORDER BY COALESCE(deleting_until, 0), unused_since, key
             LIMIT ?`,
            now - PUBLIC_COPY_GRACE_MS,
            now,
            clampedLimit,
          )
          .toArray() as KeyRow[];

        for (const candidate of candidates) {
          sql.exec(
            "UPDATE public_copies SET deleting_until = ? WHERE key = ?",
            until,
            candidate.key,
          );
        }

        tracked = (
          sql.exec("SELECT key FROM public_copies ORDER BY key").toArray() as KeyRow[]
        ).map((row) => row.key);
        claims = candidates.map((candidate) => ({ key: candidate.key, until }));
      });

      return { tracked, claims };
    },

    /**
     * Applies sweep outcomes in one transaction. A claimed result changes only a
     * row that still holds that claim, and an unclaimed one only a row nobody is
     * deleting, so overlapping sweeps cannot undo each other's claims.
     */
    finishSweep(results: readonly SweepResult[], now: number): void {
      transaction(() => {
        for (const result of results) {
          switch (result.outcome) {
            case "unused":
              sql.exec(
                `UPDATE public_copies SET unused_since = COALESCE(unused_since, ?)
                 WHERE key = ? AND (deleting_until IS NULL OR deleting_until <= ?)`,
                now,
                result.key,
                now,
              );
              break;

            case "in-use":
              sql.exec(
                `UPDATE public_copies SET unused_since = NULL, deleting_until = NULL
                 WHERE key = ? AND (deleting_until IS NULL OR deleting_until <= ? OR deleting_until = ?)`,
                result.key,
                now,
                result.claim?.until ?? null,
              );
              break;

            case "deleted":
            case "not-ours": {
              const removed = sql
                .exec(
                  "DELETE FROM public_copies WHERE key = ? AND deleting_until = ? RETURNING key",
                  result.key,
                  result.claim.until,
                )
                .toArray();
              // A public index row left behind would be imported again at the next startup.
              if (removed.length > 0) {
                sql.exec("DELETE FROM asset_index WHERE key = ? AND scope = 'public'", result.key);
              }
              break;
            }

            // The claim is left to expire: a delete that looked failed may still land,
            // and a publish must not rely on the object until then. Restarting
            // unused_since lets other copies go first in the next sweep.
            case "kept-last-copy":
            case "failed":
              sql.exec(
                "UPDATE public_copies SET unused_since = ? WHERE key = ? AND deleting_until = ?",
                now,
                result.key,
                result.claim.until,
              );
              break;
          }
        }
      });
    },
  };
}
