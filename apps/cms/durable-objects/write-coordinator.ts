// Void looks for this directory at the project root even though `sourceDir` is "src".
import { defineDurableObject } from "void/durable";
import { WriteCoordinatorObject } from "../src/server/r2/write-coordinator";

export const WriteCoordinator = defineDurableObject({
  // Fixes the stored data to this name even if the file moves.
  name: "write-coordinator",
  class: WriteCoordinatorObject,
});

export default WriteCoordinator;
