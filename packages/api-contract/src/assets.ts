// Pure upload-size decisions shared by the Web editor and the CLI
// (ADR-047, ADR-068, ADR-070, ADR-077). Kept free of browser and Bun APIs
// so both sides apply exactly the same rules.
import { DEFAULT_CMS_SETTINGS } from "./settings";

// Matches the server-side limit in ADR-068.
export const MAX_ASSET_UPLOAD_BYTES = 10_000_000;

/** The target size: shrink a long edge over the limit, never enlarge. */
export function scaledSize(
  width: number,
  height: number,
  maxLongEdgePx = DEFAULT_CMS_SETTINGS.image.maxLongEdgePx,
): { width: number; height: number } {
  const longEdge = Math.max(width, height);
  if (longEdge <= maxLongEdgePx || longEdge <= 0) {
    return { width, height };
  }
  const scale = maxLongEdgePx / longEdge;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export type UploadSourceDecision = "original" | "convert";

/**
 * ADR-070: an original WebP that needs no shrink goes up unchanged; every
 * other image is converted, even when the result would be larger than the
 * original (the server accepts nothing but WebP). `allowLargerOutput` is
 * applied by the caller once the converted size is known (ADR-073).
 */
export function decideUploadSource(input: {
  type: string;
  width: number;
  height: number;
  maxLongEdgePx?: number;
}): UploadSourceDecision {
  const maxLongEdgePx = input.maxLongEdgePx ?? DEFAULT_CMS_SETTINGS.image.maxLongEdgePx;
  if (input.type === "image/webp" && Math.max(input.width, input.height) <= maxLongEdgePx) {
    return "original";
  }
  return "convert";
}

/** `![[file.webp]]`: the reference existing Obsidian-style articles use. */
export function imageReferenceForKey(key: string): string {
  const basename = key.slice(key.lastIndexOf("/") + 1);
  return `![[${basename}]]`;
}
