import { describe, expect, it } from "vite-plus/test";
import { PUBLIC_COPY_GRACE_MS, SWEEP_LEASE_MS, type SweepClaim } from "@/server/r2/public-copies";
import { createFakePublicCopies } from "./fake-public-copies";

const T0 = 1_700_000_000_000;

function claimOf(claims: SweepClaim[], key: string): SweepClaim {
  const claim = claims.find((candidate) => candidate.key === key);
  if (!claim) {
    throw new Error(`'${key}' was not claimed.`);
  }
  return claim;
}

describe("public copy tracking in SQLite (ADR-108)", () => {
  it("imports only public rows from asset_index on startup with NULL timestamps", () => {
    const tracker = createFakePublicCopies(() => T0);
    tracker.assetIndex.record({
      key: "assets/draft-only-1.webp",
      scope: "draft",
      size: 100,
      contentType: "image/webp",
      uploadedAt: T0,
    });
    tracker.assetIndex.record({
      key: "assets/public-1.webp",
      scope: "public",
      size: 100,
      contentType: "image/webp",
      uploadedAt: T0,
    });

    tracker.reopen();

    expect(tracker.rows()).toEqual([
      { key: "assets/public-1.webp", unused_since: null, deleting_until: null },
    ]);

    // A later startup does not reset an already-recorded unused_since timestamp.
    tracker.raw.finishSweep([{ key: "assets/public-1.webp", outcome: "unused" }], T0 + 1000);
    tracker.reopen();
    expect(tracker.rows()).toEqual([
      { key: "assets/public-1.webp", unused_since: T0 + 1000, deleting_until: null },
    ]);
  });

  it("refuses protect without modifying any key while any requested key holds an active lease, and allows it once expired", () => {
    const tracker = createFakePublicCopies(() => T0);
    const keyA = "assets/a-1.webp";
    const keyB = "assets/b-1.webp";
    tracker.raw.track(keyA);
    tracker.raw.track(keyB);
    tracker.raw.finishSweep(
      [
        { key: keyA, outcome: "unused" },
        { key: keyB, outcome: "unused" },
      ],
      T0,
    );

    const claimAt = T0 + PUBLIC_COPY_GRACE_MS;
    const { claims } = tracker.raw.beginSweep(1, claimAt);
    expect(claims).toEqual([{ key: keyA, until: claimAt + SWEEP_LEASE_MS }]);

    // Even with duplicate keys, deleting lists keyA once and keyB remains untouched.
    const refused = tracker.raw.protect([keyB, keyA, keyA], claimAt + SWEEP_LEASE_MS - 1);
    expect(refused).toEqual({ ok: false, deleting: [keyA] });
    expect(tracker.rows()).toEqual([
      { key: keyA, unused_since: T0, deleting_until: claimAt + SWEEP_LEASE_MS },
      { key: keyB, unused_since: T0, deleting_until: null },
    ]);

    // Exactly at lease expiry, protect succeeds and clears both rows.
    const allowed = tracker.raw.protect([keyB, keyA], claimAt + SWEEP_LEASE_MS);
    expect(allowed).toEqual({ ok: true });
    expect(tracker.rows()).toEqual([
      { key: keyA, unused_since: null, deleting_until: null },
      { key: keyB, unused_since: null, deleting_until: null },
    ]);
  });

  it("does not insert rows for untracked keys when protect is called", () => {
    const tracker = createFakePublicCopies(() => T0);
    expect(tracker.raw.protect(["assets/legacy-1.webp"], T0)).toEqual({ ok: true });
    expect(tracker.rows()).toEqual([]);
  });

  it("enforces the exact 20-hour grace boundary and orders claims never-claimed first", () => {
    const tracker = createFakePublicCopies(() => T0);
    tracker.raw.track("assets/c-1.webp");
    tracker.raw.track("assets/b-1.webp");
    tracker.raw.track("assets/a-1.webp");
    tracker.raw.finishSweep(
      [
        { key: "assets/a-1.webp", outcome: "unused" },
        { key: "assets/b-1.webp", outcome: "unused" },
        { key: "assets/c-1.webp", outcome: "unused" },
      ],
      T0,
    );

    const tooEarly = tracker.raw.beginSweep(10, T0 + PUBLIC_COPY_GRACE_MS - 1);
    expect(tooEarly.claims).toEqual([]);
    expect(tooEarly.tracked).toEqual(["assets/a-1.webp", "assets/b-1.webp", "assets/c-1.webp"]);

    // Claim key a first and let its lease expire so it has a non-null deleting_until.
    const firstAt = T0 + PUBLIC_COPY_GRACE_MS;
    const first = tracker.raw.beginSweep(1, firstAt);
    expect(first.claims).toEqual([{ key: "assets/a-1.webp", until: firstAt + SWEEP_LEASE_MS }]);

    // After lease expiry, never-claimed keys (b, c) must be chosen before a.
    const secondAt = firstAt + SWEEP_LEASE_MS;
    const second = tracker.raw.beginSweep(2, secondAt);
    expect(second.claims.map((claim) => claim.key)).toEqual(["assets/b-1.webp", "assets/c-1.webp"]);

    const third = tracker.raw.beginSweep(1, secondAt);
    expect(third.claims.map((claim) => claim.key)).toEqual(["assets/a-1.webp"]);
  });

  it("never lets finishSweep overwrite a row held by another claim or reclaimed by protect", () => {
    const tracker = createFakePublicCopies(() => T0);
    const key = "assets/contested-1.webp";
    tracker.raw.track(key);
    tracker.assetIndex.record({
      key,
      scope: "public",
      size: 10,
      contentType: "image/webp",
      uploadedAt: T0,
    });
    tracker.raw.finishSweep([{ key, outcome: "unused" }], T0);

    const claimAt = T0 + PUBLIC_COPY_GRACE_MS;
    const firstClaim = claimOf(tracker.raw.beginSweep(1, claimAt).claims, key);
    // Lease expires and a second sweep takes over with a newer until value.
    const secondAt = claimAt + SWEEP_LEASE_MS + 1;
    const secondClaim = claimOf(tracker.raw.beginSweep(1, secondAt).claims, key);

    tracker.raw.finishSweep([{ key, outcome: "deleted", claim: firstClaim }], secondAt + 1000);
    expect(tracker.rows()).toEqual([{ key, unused_since: T0, deleting_until: secondClaim.until }]);
    expect(tracker.assetIndex.list({ scope: "public" })).toHaveLength(1);

    // An unclaimed unused result also leaves an active lease untouched.
    tracker.raw.finishSweep([{ key, outcome: "unused" }], secondAt + 2000);
    expect(tracker.rows()).toEqual([{ key, unused_since: T0, deleting_until: secondClaim.until }]);
  });

  it("keeps the existing unused_since for unclaimed unused and restarts it for kept/failed while their claim runs out", () => {
    const tracker = createFakePublicCopies(() => T0);
    tracker.raw.track("assets/u-1.webp");
    tracker.raw.track("assets/k-1.webp");
    tracker.raw.track("assets/f-1.webp");

    tracker.raw.finishSweep(
      [
        { key: "assets/u-1.webp", outcome: "unused" },
        { key: "assets/k-1.webp", outcome: "unused" },
        { key: "assets/f-1.webp", outcome: "unused" },
      ],
      T0,
    );

    // Calling unused again without a claim keeps T0.
    tracker.raw.finishSweep([{ key: "assets/u-1.webp", outcome: "unused" }], T0 + 5000);
    expect(tracker.rows().find((row) => row.key === "assets/u-1.webp")).toEqual({
      key: "assets/u-1.webp",
      unused_since: T0,
      deleting_until: null,
    });

    const claimAt = T0 + PUBLIC_COPY_GRACE_MS;
    const { claims } = tracker.raw.beginSweep(10, claimAt);
    const finishAt = claimAt + 1000;
    tracker.raw.finishSweep(
      [
        {
          key: "assets/k-1.webp",
          outcome: "kept-last-copy",
          claim: claimOf(claims, "assets/k-1.webp"),
        },
        { key: "assets/f-1.webp", outcome: "failed", claim: claimOf(claims, "assets/f-1.webp") },
        { key: "assets/u-1.webp", outcome: "in-use", claim: claimOf(claims, "assets/u-1.webp") },
      ],
      finishAt,
    );

    expect(tracker.rows()).toEqual([
      { key: "assets/f-1.webp", unused_since: finishAt, deleting_until: claimAt + SWEEP_LEASE_MS },
      { key: "assets/k-1.webp", unused_since: finishAt, deleting_until: claimAt + SWEEP_LEASE_MS },
      { key: "assets/u-1.webp", unused_since: null, deleting_until: null },
    ]);

    // A delete that looked failed may still land, so a publish waits for the claim to end.
    const failed = ["assets/f-1.webp"];
    expect(tracker.raw.protect(failed, finishAt)).toEqual({ ok: false, deleting: failed });
    expect(tracker.raw.protect(failed, claimAt + SWEEP_LEASE_MS)).toEqual({ ok: true });
  });

  it("removes both public_copies and only the public asset_index row on deleted and not-ours", () => {
    const tracker = createFakePublicCopies(() => T0);
    const deletedKey = "assets/del-1.webp";
    const foreignKey = "assets/foreign-1.webp";
    for (const key of [deletedKey, foreignKey]) {
      tracker.raw.track(key);
      tracker.assetIndex.record({
        key,
        scope: "draft",
        size: 10,
        contentType: "image/webp",
        uploadedAt: T0,
      });
      tracker.assetIndex.record({
        key,
        scope: "public",
        size: 10,
        contentType: "image/webp",
        uploadedAt: T0,
      });
    }
    tracker.raw.finishSweep(
      [
        { key: deletedKey, outcome: "unused" },
        { key: foreignKey, outcome: "unused" },
      ],
      T0,
    );

    const claimAt = T0 + PUBLIC_COPY_GRACE_MS;
    const { claims } = tracker.raw.beginSweep(10, claimAt);
    tracker.raw.finishSweep(
      [
        { key: deletedKey, outcome: "deleted", claim: claimOf(claims, deletedKey) },
        { key: foreignKey, outcome: "not-ours", claim: claimOf(claims, foreignKey) },
      ],
      claimAt + 1000,
    );

    expect(tracker.rows()).toEqual([]);
    expect(tracker.assetIndex.list({ scope: "public" })).toEqual([]);
    expect(tracker.assetIndex.list({ scope: "draft" }).map((entry) => entry.key)).toEqual([
      deletedKey,
      foreignKey,
    ]);
  });
});
