// Void looks for this directory at the project root even though `sourceDir` is "src".
import { defineDurableObject } from "void/durable";
import { WriteCoordinatorObject } from "../src/server/r2/write-coordinator";
import type { R2Write, ReservationResult } from "../src/server/r2/write-ledger";
import type { AssetIndexListFilter, AssetScope, IndexedAsset } from "../src/server/r2/asset-index";
import type { ProtectResult, SweepClaim, SweepResult } from "../src/server/r2/public-copies";

const WriteCoordinator = defineDurableObject({
  // Fixes the stored data to this name even if the file moves.
  name: "write-coordinator",
  class: WriteCoordinatorObject,
});

/**
 * The only way to ask for an R2 write: another instance name would start a second,
 * empty ledger. Do not write if this throws, since the ledger could not be read.
 */
export function reserveR2Write(write: R2Write): Promise<ReservationResult> {
  return WriteCoordinator.get("account").reserve(write);
}

/**
 * Gives back the bytes of a reservation whose write provably stored nothing
 * in R2 (ADR-096). The Class A count stays, matching what R2 billed.
 */
export function releaseReservedBytes(reservationId: number): Promise<void> {
  return WriteCoordinator.get("account").releaseReservedBytes(reservationId);
}

/** The draft-asset index lives in the same Durable Object (ADR-072). */
export function recordIndexedAsset(entry: IndexedAsset): Promise<void> {
  return WriteCoordinator.get("account").recordIndexedAsset(entry);
}

export function deleteIndexedAsset(key: string, scope: AssetScope): Promise<void> {
  return WriteCoordinator.get("account").deleteIndexedAsset(key, scope);
}

export function listIndexedAssets(filter: AssetIndexListFilter = {}): Promise<IndexedAsset[]> {
  return WriteCoordinator.get("account").listIndexedAssets(filter);
}

export function replaceIndexedScopeAssets(
  scope: AssetScope,
  entries: IndexedAsset[],
): Promise<void> {
  return WriteCoordinator.get("account").replaceIndexedScopeAssets(scope, entries);
}

/** Public-copy tracking for the daily sweep lives in the same Durable Object (ADR-108). */
export function protectPublicCopies(keys: readonly string[]): Promise<ProtectResult> {
  return WriteCoordinator.get("account").protectPublicCopies(keys);
}

export function trackPublicCopy(key: string): Promise<void> {
  return WriteCoordinator.get("account").trackPublicCopy(key);
}

export function beginPublicCopySweep(
  limit: number,
): Promise<{ tracked: string[]; claims: SweepClaim[] }> {
  return WriteCoordinator.get("account").beginPublicCopySweep(limit);
}

export function finishPublicCopySweep(results: readonly SweepResult[]): Promise<void> {
  return WriteCoordinator.get("account").finishPublicCopySweep(results);
}

export default WriteCoordinator;
