// Asset errors shared by the upload, download, and manager paths, so the
// same refusal is worded the same way whichever path reaches it.
import { CmsApiHttpError } from "@cms/api-contract/schemas";

export function storageUnavailable(
  message: string,
  hint: string,
  reason?: string,
): CmsApiHttpError {
  return new CmsApiHttpError(503, "ASSET_STORAGE_UNAVAILABLE", message, {
    hint,
    ...(reason !== undefined ? { details: { reason } } : {}),
  });
}

export function invalidAssetKeyError(): CmsApiHttpError {
  return new CmsApiHttpError(
    400,
    "VALIDATION_ERROR",
    "The asset key is not one an upload created.",
    {
      hint: "Use the key returned by an upload, such as assets/<slug>-<timestamp>-<8 hex chars>.webp or .mp4.",
    },
  );
}
