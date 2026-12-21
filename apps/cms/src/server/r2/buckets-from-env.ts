import type { AssetBucket } from "./asset-upload";

/**
 * The private draft-asset bucket (ADR-068), read by binding name.
 * An absent or misshapen binding stays undefined so uploads answer 503
 * instead of storing anywhere else; no bucket is created here.
 */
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

/**
 * The public bucket publishing copies into (ADR-083), read by binding name.
 * Tests may inject an env without the binding; an absent binding is not an
 * error by itself, only a publish that needs a copy answers 503.
 */
export function publicAssetBucketFromEnv(env: Record<string, unknown>): AssetBucket | undefined {
  return assetBucketNamedFromEnv(env, "PUBLIC_ASSETS");
}
