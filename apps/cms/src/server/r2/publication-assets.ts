// Copying a published article's assets from the draft bucket to the public
// bucket (ADR-083). The copy runs before main moves, so a deploy never
// starts against images that are not public yet; a copy left behind by a
// failed publish is kept and the next publish finds it already public.
import { extractReferencedAssetKeys, type ReferencingArticle } from "@cms/api-contract/assets";
import { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { AssetBucket } from "./asset-upload";
import type { IndexedAsset } from "./asset-index";
import { storageUnavailable } from "./asset-errors";
import type { R2Write, ReservationResult } from "./write-ledger";

const BODY_SHA256_METADATA_KEY = "sha256";

export interface PublicationAssetPlan {
  /** Referenced keys only the draft bucket holds; publishing copies them public first. */
  assetsToCopy: string[];
  /** Referenced keys held by neither bucket; publishing is refused while any remain. */
  missingAssets: string[];
}

export interface PublicationAssetBuckets {
  draftBucket?: AssetBucket;
  publicBucket?: AssetBucket;
}

export interface CopyPublicationAssetsDeps extends PublicationAssetBuckets {
  reserveR2Write: (write: R2Write) => Promise<ReservationResult>;
  /** Records a copied body in the asset index under the `public` scope (ADR-072, ADR-083). */
  recordAsset?: (entry: IndexedAsset) => Promise<void>;
  now?: () => number;
}

/** The keys one article references, ordered as the extractor meets them (ADR-072 rules). */
export function referencedAssetKeys(article: ReferencingArticle): string[] {
  return [...extractReferencedAssetKeys([article]).keys()];
}

function missingAssetsError(keys: readonly string[]): CmsApiHttpError {
  return new CmsApiHttpError(422, "MISSING_ASSETS", "Some referenced assets are not stored yet.", {
    hint: "Upload the missing images or remove the references, then publish again.",
    details: { keys: [...keys] },
  });
}

/**
 * Classifies referenced keys without writing (ADR-083). Without a public
 * bucket a key the draft bucket does not hold is assumed to be an existing
 * published asset and is not inspected: older articles reference images in
 * a public bucket this CMS was never connected to.
 */
export async function planPublicationAssets(
  keys: readonly string[],
  buckets: PublicationAssetBuckets,
): Promise<PublicationAssetPlan> {
  const assetsToCopy: string[] = [];
  const missingAssets: string[] = [];

  for (const key of keys) {
    if (buckets.publicBucket && (await buckets.publicBucket.head(key))) {
      continue;
    }
    const inDraft = buckets.draftBucket ? await buckets.draftBucket.head(key) : null;
    if (inDraft) {
      assetsToCopy.push(key);
    } else if (buckets.publicBucket) {
      missingAssets.push(key);
    }
  }

  return { assetsToCopy, missingAssets };
}

// The same refusal as an upload (ADR-067, ADR-068): a reservation the ledger
// refuses, or cannot judge, means nothing is written.
async function reserveOrThrow(
  reserveR2Write: CopyPublicationAssetsDeps["reserveR2Write"],
  write: R2Write,
): Promise<void> {
  let result: ReservationResult;
  try {
    result = await reserveR2Write(write);
  } catch {
    throw storageUnavailable(
      "The R2 write could not be reserved.",
      "Retry later; nothing was copied.",
      "usage-unavailable",
    );
  }
  if (!result.ok) {
    throw storageUnavailable(
      "The R2 write was refused before it could exceed the free tier.",
      "Retry later or free up R2 usage; nothing was copied.",
      result.reason,
    );
  }
}

/**
 * Copies every draft-only referenced asset to the public bucket: stream the
 * draft body straight into a conditional put, reserve first, and let R2
 * check the body against the draft's stored SHA-256 (ADR-080, ADR-083) —
 * a video copy must not buffer its body in the Worker. Then an index row
 * under the `public` scope. Keys already public cost no reservation and
 * no write.
 */
export async function copyPublicationAssets(
  keys: readonly string[],
  deps: CopyPublicationAssetsDeps,
): Promise<{ copied: string[] }> {
  const plan = await planPublicationAssets(keys, deps);
  if (plan.missingAssets.length > 0) {
    throw missingAssetsError(plan.missingAssets);
  }
  if (plan.assetsToCopy.length === 0) {
    return { copied: [] };
  }
  if (!deps.publicBucket) {
    // Fail closed: without a public bucket these images cannot be published,
    // and assuming they exist would ship a page with broken images (ADR-083).
    throw new CmsApiHttpError(
      503,
      "UPSTREAM_MISCONFIGURED",
      "The public asset storage is not configured.",
      {
        hint: "Configure the PUBLIC_ASSETS binding before publishing an article that references unpublished assets.",
      },
    );
  }
  const draftBucket = deps.draftBucket;
  if (!draftBucket) {
    throw missingAssetsError(plan.assetsToCopy);
  }
  const publicBucket = deps.publicBucket;
  const now = deps.now ?? Date.now;

  const copied: string[] = [];
  for (const key of plan.assetsToCopy) {
    const object = await draftBucket.get(key);
    if (!object) {
      throw missingAssetsError([key]);
    }
    // Without the stored SHA-256 the streamed copy cannot be checked, so
    // stop instead of publishing an unverifiable body (ADR-083).
    const sha256 = object.customMetadata?.[BODY_SHA256_METADATA_KEY]?.trim().toLowerCase();
    if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw storageUnavailable(
        "The draft asset cannot be verified before copying.",
        "The draft asset has no SHA-256 metadata, so its copy cannot be checked; re-upload the asset so it is stored with its SHA-256, then publish again. Nothing was copied.",
      );
    }
    const contentType =
      object.httpMetadata?.contentType ?? (key.endsWith(".mp4") ? "video/mp4" : "image/webp");

    await reserveOrThrow(deps.reserveR2Write, { bytes: object.size, classAOperations: 1 });
    const stored = await publicBucket.put(key, object.body, {
      // "Write only if nothing is there", as uploads do (ADR-068). R2 checks
      // the streamed body against `sha256` itself and rejects a mismatch, so
      // no second read-back is needed to verify the copy (ADR-080).
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: { contentType },
      customMetadata: { [BODY_SHA256_METADATA_KEY]: sha256 },
      sha256,
    });
    if (stored === null) {
      // A parallel publish copied first. Keep its copy only when it holds the
      // same body; anything else must not be published over.
      const existing = await publicBucket.head(key);
      if (existing?.customMetadata?.[BODY_SHA256_METADATA_KEY] !== sha256) {
        throw storageUnavailable(
          "The public asset already exists with different contents.",
          "Nothing was overwritten; retry publishing after checking the public asset.",
        );
      }
    }

    if (deps.recordAsset) {
      try {
        await deps.recordAsset({
          key,
          scope: "public",
          size: object.size,
          contentType,
          uploadedAt: now(),
        });
      } catch (error) {
        // The copy is already public, so an index failure must not fail the
        // publish; the index rebuild recovers the row (ADR-072).
        console.error(`Asset '${key}' was copied public but could not be indexed.`, error);
      }
    }
    copied.push(key);
  }

  return { copied };
}
