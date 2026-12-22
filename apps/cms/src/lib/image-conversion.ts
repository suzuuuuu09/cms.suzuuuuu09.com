// Browser-side image conversion for editor uploads (ADR-070). No new
// dependency: only standard browser APIs are used, and the size decisions
// are kept pure so they can be tested without a real canvas.
import {
  decideUploadSource,
  MAX_ASSET_UPLOAD_BYTES,
  scaledSize,
  stripWebpMetadata,
} from "@cms/api-contract/assets";
import { type CmsSettings, DEFAULT_CMS_SETTINGS } from "@cms/api-contract/schemas";

// The pure size decisions live with the API contract so the CLI applies the
// same rules (ADR-077); they stay importable from here for existing callers.
export {
  decideUploadSource,
  imageReferenceForKey,
  MAX_ASSET_UPLOAD_BYTES,
  scaledSize,
  type UploadSourceDecision,
} from "@cms/api-contract/assets";

/**
 * Why a conversion failed. `unsupported-webp` and `too-large` repeat
 * identically for the same input file, so retrying them cannot help; the
 * editor offers a retry only for the other kinds (ADR-070).
 */
export type ImageConversionErrorKind =
  | "unsupported-webp"
  | "too-large"
  | "unreadable"
  | "conversion-failed";

export class ImageConversionError extends Error {
  readonly kind: ImageConversionErrorKind;

  constructor(message: string, kind: ImageConversionErrorKind) {
    super(message);
    this.name = "ImageConversionError";
    this.kind = kind;
  }
}

/** True when the same file would fail the same way every time. */
export function isDeterministicConversionError(error: unknown): boolean {
  return (
    error instanceof ImageConversionError &&
    (error.kind === "unsupported-webp" || error.kind === "too-large")
  );
}

export function assertUploadSize(bytes: number): void {
  if (bytes > MAX_ASSET_UPLOAD_BYTES) {
    throw new ImageConversionError(
      "変換後の画像が大きすぎます（10 MB を超えているため送れません）。10 MB 以下になるよう、元の画像を小さくしてからお試しください。",
      "too-large",
    );
  }
}

export function isImageFile(file: { type: string }): boolean {
  return file.type.startsWith("image/");
}

/** Only the image files of a paste or drop; the rest keeps the default behaviour. */
function imageFilesIn(
  data: {
    files: ArrayLike<{ type: string }>;
  } | null,
): File[] {
  if (!data) {
    return [];
  }
  const files: File[] = [];
  for (let index = 0; index < data.files.length; index += 1) {
    const file = data.files[index];
    if (file && isImageFile(file)) {
      files.push(file as File);
    }
  }
  return files;
}

export function imageFilesFromClipboard(
  clipboardData: { files: ArrayLike<{ type: string }> } | null,
): File[] {
  return imageFilesIn(clipboardData);
}

export function imageFilesFromDrop(
  dataTransfer: { files: ArrayLike<{ type: string }> } | null,
): File[] {
  return imageFilesIn(dataTransfer);
}

// The narrow slice of the browser image APIs this module needs. Keeping it
// structural lets tests substitute fakes instead of a real canvas.
export interface ConversionBitmap {
  width: number;
  height: number;
  close(): void;
}

export interface ConversionContext {
  drawImage(image: unknown, dx: number, dy: number, dWidth: number, dHeight: number): void;
}

export interface ConversionCanvas {
  width: number;
  height: number;
  getContext(kind: "2d"): ConversionContext | null;
  convertToBlob?: (options: { type: string; quality: number }) => Promise<Blob>;
  toBlob?: (callback: (blob: Blob | null) => void, type?: string, quality?: number) => void;
}

export interface ImageConversionEnv {
  createImageBitmap(
    source: Blob,
    options?: { imageOrientation: "from-image" },
  ): Promise<ConversionBitmap>;
  createCanvas(width: number, height: number): ConversionCanvas;
}

function defaultImageConversionEnv(): ImageConversionEnv {
  return {
    createImageBitmap: (source, options) =>
      createImageBitmap(source, options as ImageBitmapOptions),
    createCanvas: (width, height) => {
      const OffscreenCanvasCtor = (globalThis as { OffscreenCanvas?: typeof OffscreenCanvas })
        .OffscreenCanvas;
      if (OffscreenCanvasCtor) {
        return new OffscreenCanvasCtor(width, height) as unknown as ConversionCanvas;
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      return canvas as unknown as ConversionCanvas;
    },
  };
}

export interface ConvertedImage {
  blob: Blob;
  /** False when the original WebP went up without re-encoding. */
  converted: boolean;
}

async function canvasToWebPBlob(canvas: ConversionCanvas, quality: number): Promise<Blob> {
  let blob: Blob | null = null;
  if (canvas.convertToBlob) {
    blob = await canvas.convertToBlob({ type: "image/webp", quality });
  } else if (canvas.toBlob) {
    blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob?.(resolve, "image/webp", quality);
    });
  }
  // Some browsers silently fall back to PNG here (Safari cannot encode
  // WebP), and the server would refuse that with a 415.
  if (!blob || blob.type !== "image/webp") {
    throw new ImageConversionError(
      "このブラウザは WebP 形式の画像を出力できないため、アップロードできません。WebP 形式の画像に変換してからアップロードするか、別のブラウザでお試しください。",
      "unsupported-webp",
    );
  }
  return blob;
}

/**
 * What may go up instead of a conversion: a WebP without its EXIF and XMP, or
 * `null` when only a conversion is safe (ADR-113).
 */
async function originalForUpload(file: File): Promise<Blob | null> {
  if (file.type !== "image/webp") {
    return null;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const stripped = stripWebpMetadata(bytes);
  if (stripped === bytes) {
    return file;
  }
  return stripped && new Blob([stripped], { type: "image/webp" });
}

export async function convertImageFile(
  file: File,
  env: ImageConversionEnv = defaultImageConversionEnv(),
  image: CmsSettings["image"] = DEFAULT_CMS_SETTINGS.image,
): Promise<ConvertedImage> {
  let bitmap: ConversionBitmap;
  try {
    bitmap = await env.createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new ImageConversionError(
      "画像を読み込めませんでした。対応していない形式の可能性があります。PNG や JPEG など、別の形式で保存し直してからお試しください。",
      "unreadable",
    );
  }

  try {
    const original = await originalForUpload(file);
    if (
      original &&
      decideUploadSource({
        type: file.type,
        width: bitmap.width,
        height: bitmap.height,
        maxLongEdgePx: image.maxLongEdgePx,
      }) === "original"
    ) {
      assertUploadSize(original.size);
      return { blob: original, converted: false };
    }

    const target = scaledSize(bitmap.width, bitmap.height, image.maxLongEdgePx);
    const canvas = env.createCanvas(target.width, target.height);
    const context = canvas.getContext("2d");
    if (!context) {
      throw new ImageConversionError(
        "画像を変換できませんでした。時間をおいてもう一度お試しください。繰り返し失敗する場合は、別の形式で保存し直してお試しください。",
        "conversion-failed",
      );
    }
    context.drawImage(bitmap, 0, 0, target.width, target.height);

    const blob = await canvasToWebPBlob(canvas, image.quality / 100);
    // ADR-073: with larger output disallowed, an original WebP whose
    // conversion would grow stays as the original file, even over the
    // long-edge limit. Non-WebP originals cannot go up unchanged.
    if (original && !image.allowLargerOutput && blob.size > original.size) {
      assertUploadSize(original.size);
      return { blob: original, converted: false };
    }
    assertUploadSize(blob.size);
    return { blob, converted: true };
  } finally {
    bitmap.close();
  }
}
