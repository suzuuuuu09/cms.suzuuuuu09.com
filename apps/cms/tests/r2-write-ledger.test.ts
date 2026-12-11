import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createWriteLedger, type LedgerSql } from "@/server/r2/write-ledger";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 8);
const NO_USAGE = { storageBytes: 0, classAOperations: 0 };

function openLedger() {
  const db = new DatabaseSync(":memory:");
  const sql: LedgerSql = {
    exec: (query, ...params) => {
      const rows = db.prepare(query).all(...(params as SQLInputValue[]));
      return { toArray: () => rows };
    },
  };
  return createWriteLedger(sql);
}

describe("R2 write ledger", () => {
  it("accepts writes up to 80% of the free storage and refuses the next byte", () => {
    const ledger = openLedger();
    const usage = { storageBytes: 7_999_999_000, classAOperations: 0 };

    expect(ledger.reserve({ bytes: 1_000, classAOperations: 1 }, usage, NOW)).toEqual({
      ok: true,
      reservationId: 1,
    });
    expect(ledger.reserve({ bytes: 1, classAOperations: 1 }, usage, NOW)).toEqual({
      ok: false,
      reason: "storage-limit",
    });
  });

  it("refuses a write whose Class A operations pass 80% of the free tier", () => {
    const ledger = openLedger();
    const usage = { storageBytes: 0, classAOperations: 799_990 };

    expect(ledger.reserve({ bytes: 0, classAOperations: 10 }, usage, NOW)).toEqual({
      ok: true,
      reservationId: 1,
    });
    expect(ledger.reserve({ bytes: 0, classAOperations: 1 }, usage, NOW)).toEqual({
      ok: false,
      reason: "class-a-limit",
    });
  });

  it("counts a reservation for the longest billing month, then forgets it", () => {
    const ledger = openLedger();
    const fillsTheLimit = { bytes: 8_000_000_000, classAOperations: 1 };
    ledger.reserve(fillsTheLimit, NO_USAGE, NOW);

    expect(ledger.reserve(fillsTheLimit, NO_USAGE, NOW + 31 * DAY_MS).ok).toBe(false);
    expect(ledger.reserve(fillsTheLimit, NO_USAGE, NOW + 33 * DAY_MS).ok).toBe(true);
  });

  it("gives back released bytes so the same capacity can be reserved again (ADR-096)", () => {
    const ledger = openLedger();
    const fillsTheLimit = { bytes: 8_000_000_000, classAOperations: 1 };

    const first = ledger.reserve(fillsTheLimit, NO_USAGE, NOW);
    if (!first.ok) {
      throw new Error("Expected the first reservation to be accepted.");
    }
    expect(ledger.reserve(fillsTheLimit, NO_USAGE, NOW).ok).toBe(false);

    ledger.releaseReservedBytes(first.reservationId);

    expect(ledger.reserve(fillsTheLimit, NO_USAGE, NOW).ok).toBe(true);
  });

  it("keeps the Class A count of a released reservation (ADR-096)", () => {
    const ledger = openLedger();
    const usage = { storageBytes: 0, classAOperations: 799_999 };

    const first = ledger.reserve({ bytes: 1_000, classAOperations: 1 }, usage, NOW);
    if (!first.ok) {
      throw new Error("Expected the first reservation to be accepted.");
    }

    ledger.releaseReservedBytes(first.reservationId);

    // The bytes are back, but the billed Class A operation is not: one more
    // write would pass 80% of the free tier on operations alone.
    expect(ledger.reserve({ bytes: 1_000, classAOperations: 1 }, usage, NOW)).toEqual({
      ok: false,
      reason: "class-a-limit",
    });
  });

  it("does nothing when releasing a reservation that has already expired (ADR-096)", () => {
    const ledger = openLedger();

    const first = ledger.reserve({ bytes: 1_000, classAOperations: 1 }, NO_USAGE, NOW);
    if (!first.ok) {
      throw new Error("Expected the first reservation to be accepted.");
    }
    // Reserving past the lifetime deletes the expired row first.
    ledger.reserve({ bytes: 1, classAOperations: 1 }, NO_USAGE, NOW + 33 * DAY_MS);

    expect(() => ledger.releaseReservedBytes(first.reservationId)).not.toThrow();
  });

  it.each([
    { bytes: Number.NaN, classAOperations: 1 },
    { bytes: -1, classAOperations: 1 },
    { bytes: 1, classAOperations: 0 },
    { bytes: 1, classAOperations: Number.NaN },
  ])("rejects a size it cannot add up: %o", (write) => {
    expect(() => openLedger().reserve(write, NO_USAGE, NOW)).toThrow(RangeError);
  });
});
