// One stored image back out of the private bucket (ADR-069). A download is
// a single `get`: it returns the metadata together with the body, so no
// `head` is spent confirming what the `get` already tells us (ADR-056 caps
// reads at two per request; one is enough).
import { ASSET_KEY_RE } from "@cms/api-contract/assets";
import { CmsApiHttpError, type GetAssetQuery } from "@cms/api-contract/schemas";
import type { AssetDownload } from "@cms/api-contract/server";
import type { AssetBucket } from "./asset-upload";
import { invalidAssetKeyError, storageUnavailable } from "./asset-errors";

export interface AssetDownloadDeps {
  bucket?: Pick<AssetBucket, "get">;
}

export function createAssetDownloader(deps: AssetDownloadDeps) {
  return async function getAsset({ key }: GetAssetQuery): Promise<AssetDownload> {
    // Only the key shape uploads create may leave the bucket. Anything else
    // — an idempotency record, a traversal, a public-bucket key — is refused
    // before the bucket is read at all.
    if (!ASSET_KEY_RE.test(key)) {
      throw invalidAssetKeyError();
    }

    const bucket = deps.bucket;
    if (!bucket) {
      throw storageUnavailable(
        "The draft asset storage is not configured.",
        "Configure the private R2 binding for draft assets before downloading an image.",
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
