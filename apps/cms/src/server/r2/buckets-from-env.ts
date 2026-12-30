import type { AssetBucket } from "./asset-upload";

function assetBucketNamedFromEnv(
  env: Record<string, unknown>,
  name: string,
): AssetBucket | undefined {
  const bucket = env[name];
  if (typeof bucket !== "object" || bucket === null) {
    return undefined;
  }
  const candidate = bucket as Partial<AssetBucket>;
  return typeof candidate.put === "function" &&
    typeof candidate.head === "function" &&
    typeof candidate.get === "function"
    ? (bucket as AssetBucket)
    : undefined;
}

export function assetBucketFromEnv(env: Record<string, unknown>): AssetBucket | undefined {
  return assetBucketNamedFromEnv(env, "DRAFT_ASSETS");
}

export function publicAssetBucketFromEnv(env: Record<string, unknown>): AssetBucket | undefined {
  return assetBucketNamedFromEnv(env, "PUBLIC_ASSETS");
}
