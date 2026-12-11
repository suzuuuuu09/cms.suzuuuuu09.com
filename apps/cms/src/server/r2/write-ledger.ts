import type { R2Usage } from "./usage";

// 80% of R2's monthly free tier: usage figures are estimates and arrive late (ADR-056).
const MAX_STORAGE_BYTES = 8_000_000_000;
const MAX_CLASS_A_OPERATIONS = 800_000;

// The longest billing month plus a day, because the write happens some time after its reservation.
const RESERVATION_LIFETIME_MS = 32 * 24 * 60 * 60 * 1000;

export interface R2Write {
  bytes: number;
  /** Every Class A operation the write makes, such as each part of a multipart upload. */
  classAOperations: number;
}

export type ReservationResult =
  | { ok: true; reservationId: number }
  | { ok: false; reason: "storage-limit" | "class-a-limit" | "usage-unavailable" };

/** The part of a Durable Object's `SqlStorage` the ledger uses. */
export interface LedgerSql {
  exec(query: string, ...params: unknown[]): { toArray(): unknown[] };
}

export function assertValidR2Write(write: R2Write): void {
  // NaN would pass every limit when reserving, since comparing with it is always false.
  if (
    !Number.isSafeInteger(write.bytes) ||
    write.bytes < 0 ||
    !Number.isSafeInteger(write.classAOperations) ||
    write.classAOperations < 1
  ) {
    throw new RangeError("An R2 write needs its size and at least one Class A operation.");
  }
}

export function createWriteLedger(sql: LedgerSql) {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS reserved_writes (
      reserved_at INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      class_a_operations INTEGER NOT NULL
    )`,
  );

  return {
    /** Synchronous, so that no other reservation can be judged between the check and the insert. */
    reserve(write: R2Write, usage: R2Usage, now: number): ReservationResult {
      assertValidR2Write(write);

      sql.exec("DELETE FROM reserved_writes WHERE reserved_at < ?", now - RESERVATION_LIFETIME_MS);

      const [reservedTotal] = sql
        .exec(
          `SELECT
            COALESCE(SUM(bytes), 0) AS bytes,
            COALESCE(SUM(class_a_operations), 0) AS classAOperations
          FROM reserved_writes`,
        )
        .toArray() as [R2Write];

      if (usage.storageBytes + reservedTotal.bytes + write.bytes > MAX_STORAGE_BYTES) {
        return { ok: false, reason: "storage-limit" };
      }
      if (
        usage.classAOperations + reservedTotal.classAOperations + write.classAOperations >
        MAX_CLASS_A_OPERATIONS
      ) {
        return { ok: false, reason: "class-a-limit" };
      }

      // The implicit rowid identifies the row without adding a column: every
      // existing table already has one, so no rebuild migration is needed
      // (ADR-096). A release is only ever attempted by the request that made
      // the reservation, so rowid reuse after expiry cannot alias a live one.
      const inserted = sql
        .exec(
          "INSERT INTO reserved_writes (reserved_at, bytes, class_a_operations) VALUES (?, ?, ?) RETURNING rowid AS id",
          now,
          write.bytes,
          write.classAOperations,
        )
        .toArray() as { id: number }[];
      return { ok: true, reservationId: inserted[0]?.id ?? 0 };
    },

    /**
     * Gives back only the bytes of one reservation (ADR-096). The row and its
     * Class A count stay until expiry, because a failed conditional write is
     * still billed; zeroing the bytes is enough because capacity is judged on
     * the sums. A missing row (already expired) matches nothing.
     */
    releaseReservedBytes(reservationId: number): void {
      sql.exec("UPDATE reserved_writes SET bytes = 0 WHERE rowid = ?", reservationId);
    },
  };
}
