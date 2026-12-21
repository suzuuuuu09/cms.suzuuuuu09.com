import { describe, expect, it } from "vite-plus/test";
import { assetBucketFromEnv } from "../src/server/r2/buckets-from-env";
import { FakeAssetBucket } from "./fake-asset-bucket";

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
