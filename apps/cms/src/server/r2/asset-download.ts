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
