import { decideUploadSource, stripWebpMetadata } from "@cms/api-contract/assets";
import type { CmsSettings } from "@cms/api-contract/schemas";
import { CliError } from "./errors";

// Only the slice of Bun.Image this converter uses (ADR-077). Bun's types are
// not added as a dependency; this runs only under Bun and is faked in tests
// through the pure decision below.
interface BunImageInstance {
  metadata(): Promise<{ width: number; height: number; format: string }>;
  resize(
    width: number,
    height: number,
    options: { fit: "inside"; withoutEnlargement: boolean },
  ): BunImageInstance;
  webp(options: { quality: number }): BunImageInstance;
  bytes(): Promise<Uint8Array>;
}

interface BunImageConstructor {
  new (bytes: Uint8Array): BunImageInstance;
}

export interface BunImageMetadata {
  width: number;
  height: number;
  format: string;
}

/**
 * Whether the original goes up without re-encoding. Without `convertedBytes` this
 * is the pre-conversion decision (ADR-070): a WebP within the long-edge
 * limit stays original. With it, `allowLargerOutput: false` also keeps an
 * original WebP whose conversion would grow (ADR-073).
 */
export function decideBunConversion(
  input: BunImageMetadata & {
    image: CmsSettings["image"];
    originalBytes: number;
    convertedBytes?: number;
  },
): "original" | "convert" {
  const type = input.format === "webp" ? "image/webp" : `image/${input.format}`;
  if (
    decideUploadSource({
      type,
      width: input.width,
      height: input.height,
      maxLongEdgePx: input.image.maxLongEdgePx,
    }) === "original"
  ) {
    return "original";
  }
  if (
    input.convertedBytes !== undefined &&
    !input.image.allowLargerOutput &&
    input.format === "webp" &&
    input.convertedBytes > input.originalBytes
  ) {
    return "original";
  }
  return "convert";
}

const BUN_REQUIRED_HINT = "Bun をインストールするか、`bun` で CLI を実行してください。";

export function createBunImageConverter(): (
  bytes: Uint8Array,
  image: CmsSettings["image"],
) => Promise<{ bytes: Uint8Array; converted: boolean }> {
  return async (bytes, image) => {
    const BunImage = (globalThis as { Bun?: { Image: BunImageConstructor } }).Bun?.Image;
    if (!BunImage) {
      throw new CliError("BUN_REQUIRED", "画像の変換には Bun が必要です。", {
        hint: BUN_REQUIRED_HINT,
      });
    }

    let metadata: BunImageMetadata;
    try {
      metadata = await new BunImage(bytes).metadata();
    } catch (error) {
      throw new CliError("IMAGE_UNREADABLE", "画像を読み込めませんでした。", {
        hint: "対応している画像ファイルか確認してください。",
        cause: error,
      });
    }

    // Without EXIF and XMP; `null` when only a conversion is safe (ADR-113).
    const original = metadata.format === "webp" ? stripWebpMetadata(new Uint8Array(bytes)) : null;
    if (
      original &&
      decideBunConversion({
        ...metadata,
        image,
        originalBytes: original.length,
      }) === "original"
    ) {
      return { bytes: original, converted: false };
    }

    let convertedBytes: Uint8Array;
    try {
      // EXIF orientation follows Bun.Image's default (autoOrient: true).
      convertedBytes = await new BunImage(bytes)
        .resize(image.maxLongEdgePx, image.maxLongEdgePx, {
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality: image.quality })
        .bytes();
    } catch (error) {
      throw new CliError("IMAGE_UNREADABLE", "画像を読み込めませんでした。", {
        hint: "対応している画像ファイルか確認してください。",
        cause: error,
      });
    }

    if (
      original &&
      decideBunConversion({
        ...metadata,
        image,
        originalBytes: original.length,
        convertedBytes: convertedBytes.length,
      }) === "original"
    ) {
      return { bytes: original, converted: false };
    }
    return { bytes: convertedBytes, converted: true };
  };
}
