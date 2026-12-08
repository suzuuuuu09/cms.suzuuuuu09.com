// Void looks for this directory at the project root even though `sourceDir` is "src".
import { defineDurableObject } from "void/durable";
import { WriteCoordinatorObject } from "../src/server/r2/write-coordinator";
import type { R2Write, ReservationResult } from "../src/server/r2/write-ledger";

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

export default WriteCoordinator;
