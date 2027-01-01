import { decideUploadSource, MAX_ASSET_UPLOAD_BYTES, scaledSize } from "@cms/api-contract/assets";
import { type CmsSettings, DEFAULT_CMS_SETTINGS } from "@cms/api-contract/schemas";

export {
  decideUploadSource,
  imageReferenceForKey,
  MAX_ASSET_UPLOAD_BYTES,
  scaledSize,
  type UploadSourceDecision,
} from "@cms/api-contract/assets";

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
    if (
      decideUploadSource({
        type: file.type,
        width: bitmap.width,
        height: bitmap.height,
        maxLongEdgePx: image.maxLongEdgePx,
      }) === "original"
    ) {
      assertUploadSize(file.size);
      return { blob: file, converted: false };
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
    if (!image.allowLargerOutput && file.type === "image/webp" && blob.size > file.size) {
      assertUploadSize(file.size);
      return { blob: file, converted: false };
    }
    assertUploadSize(blob.size);
    return { blob, converted: true };
  } finally {
    bitmap.close();
  }
}
