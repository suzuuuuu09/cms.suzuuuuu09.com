import { describe, expect, it, vi } from "vite-plus/test";
import { assetBucketFromEnv } from "../src/server/api-app";
import { FakeAssetBucket } from "./fake-asset-bucket";

// The reservation binding exists only inside a Worker (ADR-067); these tests
// only read the bucket binding out of the environment, so a permissive
// stand-in is enough to load the module.
vi.mock("../durable-objects/write-coordinator", () => ({
  reserveR2Write: async () => ({ ok: true as const, reservationId: 1 }),
  protectPublicCopies: async () => ({ ok: true as const }),
  trackPublicCopy: async () => {},
  beginPublicCopySweep: async () => ({ tracked: [], claims: [] }),
  finishPublicCopySweep: async () => {},
}));

describe("the DRAFT_ASSETS binding read from the environment (ADR-068)", () => {
  it("stays unconfigured when DRAFT_ASSETS is absent", () => {
    expect(assetBucketFromEnv({})).toBeUndefined();
  });

  it("stays unconfigured when DRAFT_ASSETS is not an object", () => {
    for (const value of ["bucket", 42, true, null]) {
      expect(assetBucketFromEnv({ DRAFT_ASSETS: value })).toBeUndefined();
    }
  });

  it("stays unconfigured when put, head, or get is missing or not a function", () => {
    const full = {
      put: async () => null,
      head: async () => null,
      get: async () => null,
    };

    expect(assetBucketFromEnv({ DRAFT_ASSETS: {} })).toBeUndefined();

    for (const key of ["put", "head", "get"] as const) {
      expect(assetBucketFromEnv({ DRAFT_ASSETS: { ...full, [key]: undefined } })).toBeUndefined();
      expect(
        assetBucketFromEnv({ DRAFT_ASSETS: { ...full, [key]: "not a function" } }),
      ).toBeUndefined();
    }
  });

  it("uses the binding when put, head, and get are all functions", () => {
    const bucket = new FakeAssetBucket();

    expect(assetBucketFromEnv({ DRAFT_ASSETS: bucket })).toBe(bucket);
  });
});
