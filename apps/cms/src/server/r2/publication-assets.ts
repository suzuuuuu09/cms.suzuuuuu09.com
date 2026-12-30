import { extractReferencedAssetKeys, type ReferencingArticle } from "@cms/api-contract/assets";
import { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { AssetBucket } from "./asset-upload";
import type { IndexedAsset } from "./asset-index";
import { storageUnavailable } from "./asset-errors";
import { PUBLICATION_DEADLINE_MS, type ProtectResult, type PublicCopyStore } from "./public-copies";
import type { R2Write, ReservationResult } from "./write-ledger";

const BODY_SHA256_METADATA_KEY = "sha256";

export interface PublicationAssetPlan {
  assetsToCopy: string[];
  missingAssets: string[];
}

export interface PublicStorage {
  bucket: AssetBucket;
  copies: Pick<PublicCopyStore, "protect" | "track">;
}

export interface PublicationAssetBuckets {
  draftBucket?: AssetBucket;
  publicStorage?: PublicStorage;
}

export interface CopyPublicationAssetsDeps extends PublicationAssetBuckets {
  reserveR2Write: (write: R2Write) => Promise<ReservationResult>;
  recordAsset?: (entry: IndexedAsset) => Promise<void>;
  now?: () => number;
}

export function referencedAssetKeys(article: ReferencingArticle): string[] {
  return [...extractReferencedAssetKeys([article]).keys()];
}

function missingAssetsError(keys: readonly string[]): CmsApiHttpError {
  return new CmsApiHttpError(422, "MISSING_ASSETS", "Some referenced assets are not stored yet.", {
    hint: "Upload the missing images or remove the references, then publish again.",
    details: { keys: [...keys] },
  });
}

export async function planPublicationAssets(
  keys: readonly string[],
  buckets: PublicationAssetBuckets,
): Promise<PublicationAssetPlan> {
  const assetsToCopy: string[] = [];
  const missingAssets: string[] = [];

  const publicBucket = buckets.publicStorage?.bucket;
  for (const key of keys) {
    if (publicBucket && (await publicBucket.head(key))) {
      continue;
    }
    const inDraft = buckets.draftBucket ? await buckets.draftBucket.head(key) : null;
    if (inDraft) {
      assetsToCopy.push(key);
    } else if (publicBucket) {
      missingAssets.push(key);
    }
  }

  return { assetsToCopy, missingAssets };
}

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

function noop(): void {}

export async function copyPublicationAssets(
  keys: readonly string[],
  deps: CopyPublicationAssetsDeps,
): Promise<{ copied: string[]; assertStillProtected: () => void }> {
  if (keys.length === 0) {
    return { copied: [], assertStillProtected: noop };
  }

  const now = deps.now ?? Date.now;
  let assertStillProtected: () => void = noop;

  if (deps.publicStorage) {
    const startedAt = now();
    let protectedResult: ProtectResult;
    try {
      protectedResult = await deps.publicStorage.copies.protect(keys);
    } catch {
      throw storageUnavailable(
        "The public asset copy tracking could not be updated.",
        "Retry later; nothing was copied.",
        "asset-tracking-unavailable",
      );
    }
    if (!protectedResult.ok) {
      throw storageUnavailable(
        "One or more referenced assets are being cleaned up.",
        "Retry publishing in a few minutes; nothing was copied.",
        "asset-cleanup",
      );
    }
    assertStillProtected = () => {
      if (now() - startedAt >= PUBLICATION_DEADLINE_MS) {
        throw storageUnavailable(
          "The publication took longer than the asset protection window.",
          "Retry publishing; main was not updated.",
          "publication-timeout",
        );
      }
    };
  }

  const plan = await planPublicationAssets(keys, deps);
  if (plan.missingAssets.length > 0) {
    throw missingAssetsError(plan.missingAssets);
  }
  if (plan.assetsToCopy.length === 0) {
    return { copied: [], assertStillProtected };
  }
  if (!deps.publicStorage) {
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
  const publicBucket = deps.publicStorage.bucket;
  const copies = deps.publicStorage.copies;

  const copied: string[] = [];
  for (const key of plan.assetsToCopy) {
    const object = await draftBucket.get(key);
    if (!object) {
      throw missingAssetsError([key]);
    }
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
    // Checked before tracking too: a late `track` would clear a claim taken since.
    assertStillProtected();
    try {
      await copies.track(key);
    } catch {
      throw storageUnavailable(
        "The public asset copy tracking could not be updated.",
        "Retry later; nothing was copied.",
        "asset-tracking-unavailable",
      );
    }
    assertStillProtected();

    const stored = await publicBucket.put(key, object.body, {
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
        console.error(`Asset '${key}' was copied public but could not be indexed.`, error);
      }
    }
    copied.push(key);
  }

  return { copied, assertStillProtected };
}
