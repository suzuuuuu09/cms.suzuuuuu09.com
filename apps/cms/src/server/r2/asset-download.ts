// One stored image back out of the private bucket (ADR-069). A download is
// a single `get`: it returns the metadata together with the body, so no
// `head` is spent confirming what the `get` already tells us (ADR-056 caps
// reads at two per request; one is enough).
import { CmsApiHttpError, type GetAssetQuery } from "@cms/api-contract/schemas";
import type { AssetDownload } from "@cms/api-contract/server";
import { ASSET_KEY_RE, type AssetBucket } from "./asset-upload";

export interface AssetDownloadDeps {
  bucket?: Pick<AssetBucket, "get">;
}

export function createAssetDownloader(deps: AssetDownloadDeps) {
  return async function getAsset({ key }: GetAssetQuery): Promise<AssetDownload> {
    // Only the key shape uploads create may leave the bucket. Anything else
    // — an idempotency record, a traversal, a public-bucket key — is refused
    // before the bucket is read at all.
    if (!ASSET_KEY_RE.test(key)) {
      throw new CmsApiHttpError(
        400,
        "VALIDATION_ERROR",
        "The asset key is not one an upload created.",
        {
          hint: "Use the key returned by an upload, such as assets/<slug>-<timestamp>.webp or .mp4.",
        },
      );
    }

    const bucket = deps.bucket;
    if (!bucket) {
      throw new CmsApiHttpError(
        503,
        "ASSET_STORAGE_UNAVAILABLE",
        "The draft asset storage is not configured.",
        {
          hint: "Configure the private R2 binding for draft assets before downloading an image.",
        },
      );
    }

    const object = await bucket.get(key);
    if (!object) {
      throw new CmsApiHttpError(404, "NOT_FOUND", `Asset '${key}' was not found.`);
    }

    return {
      body: object.body,
      contentType: object.httpMetadata?.contentType || "application/octet-stream",
      etag: object.httpEtag,
    };
  };
}
