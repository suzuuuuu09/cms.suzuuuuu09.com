import { type CmsSettings, DEFAULT_CMS_SETTINGS } from "@cms/api-contract/schemas";
import { describe, expect, it } from "vite-plus/test";
import {
  assertUploadSize,
  convertImageFile,
  decideUploadSource,
  type ImageConversionEnv,
  ImageConversionError,
  imageFilesFromClipboard,
  imageFilesFromDrop,
  imageReferenceForKey,
  isDeterministicConversionError,
  MAX_ASSET_UPLOAD_BYTES,
  scaledSize,
} from "@/lib/image-conversion";
import {
  exif,
  PIXELS,
  vp8x,
  VP8X_FLAGS,
  webp as webpBytes,
} from "../../../packages/api-contract/tests/webp-fixture";

const PLAIN_WEBP = webpBytes(PIXELS);

function imageSettings(overrides: Partial<CmsSettings["image"]> = {}): CmsSettings["image"] {
  return { ...DEFAULT_CMS_SETTINGS.image, ...overrides };
}

describe("scaledSize (ADR-070)", () => {
  it("shrinks only the long edge over 1200px, keeping the ratio", () => {
    expect(scaledSize(2400, 1200)).toEqual({ width: 1200, height: 600 });
    expect(scaledSize(800, 2400)).toEqual({ width: 400, height: 1200 });
    expect(scaledSize(2401, 100)).toEqual({ width: 1200, height: 50 });
  });

  it("never enlarges an image that already fits", () => {
    expect(scaledSize(1200, 900)).toEqual({ width: 1200, height: 900 });
    expect(scaledSize(100, 50)).toEqual({ width: 100, height: 50 });
  });

  it("shrinks to the configured long edge instead of the default (ADR-073)", () => {
    expect(scaledSize(2400, 1200, 800)).toEqual({ width: 800, height: 400 });
    expect(scaledSize(2400, 1200, 3000)).toEqual({ width: 2400, height: 1200 });
    expect(scaledSize(1000, 500, 600)).toEqual({ width: 600, height: 300 });
  });
});

describe("decideUploadSource (ADR-070)", () => {
  it("sends a small WebP unchanged", () => {
    expect(decideUploadSource({ type: "image/webp", width: 1200, height: 800 })).toBe("original");
    expect(decideUploadSource({ type: "image/webp", width: 100, height: 100 })).toBe("original");
  });

  it("converts a WebP over the long-edge limit so it can shrink", () => {
    expect(decideUploadSource({ type: "image/webp", width: 2400, height: 1200 })).toBe("convert");
  });

  it("converts non-WebP images even when they fit, whatever the size outcome", () => {
    expect(decideUploadSource({ type: "image/png", width: 100, height: 100 })).toBe("convert");
    expect(decideUploadSource({ type: "image/jpeg", width: 4000, height: 3000 })).toBe("convert");
  });

  it("uses the configured long edge for the keep-original decision (ADR-073)", () => {
    expect(
      decideUploadSource({ type: "image/webp", width: 1000, height: 500, maxLongEdgePx: 600 }),
    ).toBe("convert");
    expect(
      decideUploadSource({ type: "image/webp", width: 2000, height: 1000, maxLongEdgePx: 3000 }),
    ).toBe("original");
  });
});

describe("assertUploadSize", () => {
  it("rejects only what the server would refuse as too large, as a deterministic failure", () => {
    expect(() => assertUploadSize(MAX_ASSET_UPLOAD_BYTES)).not.toThrow();

    let caught: unknown;
    try {
      assertUploadSize(MAX_ASSET_UPLOAD_BYTES + 1);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ImageConversionError);
    expect((caught as ImageConversionError).kind).toBe("too-large");
    expect((caught as Error).message).toMatch(/大きすぎます/);
    expect(isDeterministicConversionError(caught)).toBe(true);
  });
});

describe("imageReferenceForKey", () => {
  it("inserts only the basename, like existing articles", () => {
    expect(imageReferenceForKey("assets/my-article-1795748400000.webp")).toBe(
      "![[my-article-1795748400000.webp]]",
    );
    expect(imageReferenceForKey("assets/a-1.webp")).toBe("![[a-1.webp]]");
  });
});

describe("paste and drop file selection", () => {
  const png = new File(["png"], "a.png", { type: "image/png" });
  const text = new File(["memo"], "memo.txt", { type: "text/plain" });
  const webp = new File(["webp"], "b.webp", { type: "image/webp" });

  it("takes only image files from the clipboard, leaving text paste alone", () => {
    expect(imageFilesFromClipboard({ files: [text] })).toEqual([]);
    expect(imageFilesFromClipboard({ files: [png, text, webp] })).toEqual([png, webp]);
    expect(imageFilesFromClipboard(null)).toEqual([]);
  });

  it("takes only image files from a drop", () => {
    expect(imageFilesFromDrop({ files: [text, png] })).toEqual([png]);
    expect(imageFilesFromDrop(null)).toEqual([]);
  });
});

interface FakeConversion {
  env: ImageConversionEnv;
  canvases: Array<{ width: number; height: number }>;
  drawn: Array<{ width: number; height: number }>;
  qualities: number[];
  closed: () => number;
}

function fakeEnv(options: {
  width: number;
  height: number;
  blobType?: string;
  blobSize?: number;
  useToBlob?: boolean;
}): FakeConversion {
  const canvases: FakeConversion["canvases"] = [];
  const drawn: FakeConversion["drawn"] = [];
  const qualities: FakeConversion["qualities"] = [];
  let closes = 0;
  const blobType = options.blobType ?? "image/webp";
  const blobSize = options.blobSize ?? 100;

  const makeBlob = () => new Blob([new Uint8Array(blobSize)], { type: blobType });

  const env: ImageConversionEnv = {
    createImageBitmap: async () => ({
      width: options.width,
      height: options.height,
      close() {
        closes += 1;
      },
    }),
    createCanvas: (width, height) => {
      canvases.push({ width, height });
      const canvas = {
        width,
        height,
        getContext: () => ({
          drawImage: (
            _image: unknown,
            _dx: number,
            _dy: number,
            dWidth: number,
            dHeight: number,
          ) => {
            drawn.push({ width: dWidth, height: dHeight });
          },
        }),
        ...(options.useToBlob
          ? {
              toBlob: (callback: (blob: Blob | null) => void, _type?: string, quality?: number) => {
                if (quality !== undefined) {
                  qualities.push(quality);
                }
                callback(makeBlob());
              },
            }
          : {
              convertToBlob: async (optionsArg: { type: string; quality: number }) => {
                qualities.push(optionsArg.quality);
                return makeBlob();
              },
            }),
      };
      return canvas;
    },
  };

  return { env, canvases, drawn, qualities, closed: () => closes };
}

describe("convertImageFile", () => {
  it("sends a fitting WebP original unchanged without touching a canvas", async () => {
    const file = new File([PLAIN_WEBP], "photo.webp", { type: "image/webp" });
    const fake = fakeEnv({ width: 800, height: 600 });

    const result = await convertImageFile(file, fake.env);

    expect(result.converted).toBe(false);
    expect(result.blob).toBe(file);
    expect(fake.canvases).toEqual([]);
    expect(fake.closed()).toBe(1);
  });

  it("removes the place and time from a WebP that goes up as the original (ADR-113)", async () => {
    const file = new File([webpBytes(vp8x(VP8X_FLAGS.exif), PIXELS, exif())], "photo.webp", {
      type: "image/webp",
    });

    const fits = await convertImageFile(file, fakeEnv({ width: 800, height: 600 }).env);
    const wouldGrow = await convertImageFile(
      file,
      fakeEnv({ width: 2400, height: 1200, blobSize: 50_000 }).env,
      imageSettings({ allowLargerOutput: false }),
    );

    for (const { blob, converted } of [fits, wouldGrow]) {
      expect(converted).toBe(false);
      expect(blob.type).toBe("image/webp");
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(webpBytes(vp8x(0), PIXELS));
    }
  });

  it("converts a WebP whose metadata cannot be dropped, even if it grows (ADR-113)", async () => {
    const rotated = webpBytes(vp8x(VP8X_FLAGS.exif), PIXELS, exif({ orientation: 6 }));
    const settings = imageSettings({ allowLargerOutput: false });

    for (const bytes of [rotated, new TextEncoder().encode("broken")]) {
      const file = new File([bytes], "photo.webp", { type: "image/webp" });
      const fake = fakeEnv({ width: 800, height: 600, blobSize: 50_000 });

      const result = await convertImageFile(file, fake.env, settings);

      expect(result.converted).toBe(true);
      expect(result.blob.size).toBe(50_000);
    }
  });

  it("shrinks a large WebP on a canvas sized to the long edge", async () => {
    const file = new File([PLAIN_WEBP], "photo.webp", { type: "image/webp" });
    const fake = fakeEnv({ width: 2400, height: 1200 });

    const result = await convertImageFile(file, fake.env);

    expect(result.converted).toBe(true);
    expect(result.blob.type).toBe("image/webp");
    expect(fake.canvases).toEqual([{ width: 1200, height: 600 }]);
    expect(fake.drawn).toEqual([{ width: 1200, height: 600 }]);
    expect(fake.closed()).toBe(1);
  });

  it("passes the configured quality to the canvas (ADR-073)", async () => {
    const file = new File(["tiny"], "icon.png", { type: "image/png" });
    const fake = fakeEnv({ width: 100, height: 100 });

    await convertImageFile(file, fake.env, imageSettings({ quality: 40 }));

    expect(fake.qualities).toEqual([0.4]);
  });

  it("shrinks and keeps originals according to the configured long edge (ADR-073)", async () => {
    const webp = new File([PLAIN_WEBP], "photo.webp", { type: "image/webp" });

    const shrinkFake = fakeEnv({ width: 1000, height: 500 });
    const shrunk = await convertImageFile(
      webp,
      shrinkFake.env,
      imageSettings({ maxLongEdgePx: 600 }),
    );
    expect(shrunk.converted).toBe(true);
    expect(shrinkFake.canvases).toEqual([{ width: 600, height: 300 }]);

    const keepFake = fakeEnv({ width: 2000, height: 1000 });
    const kept = await convertImageFile(webp, keepFake.env, imageSettings({ maxLongEdgePx: 3000 }));
    expect(kept.converted).toBe(false);
    expect(kept.blob).toBe(webp);
    expect(keepFake.canvases).toEqual([]);
  });

  it("sends the original WebP when conversion would grow it and larger output is disallowed (ADR-073)", async () => {
    const file = new File([PLAIN_WEBP], "photo.webp", { type: "image/webp" });
    const fake = fakeEnv({ width: 2400, height: 1200, blobSize: 50_000 });

    const result = await convertImageFile(
      file,
      fake.env,
      imageSettings({ allowLargerOutput: false }),
    );

    expect(result.converted).toBe(false);
    expect(result.blob).toBe(file);
  });

  it("still sends the converted non-WebP when larger output is disallowed (ADR-073)", async () => {
    const file = new File(["tiny"], "icon.png", { type: "image/png" });
    const fake = fakeEnv({ width: 100, height: 100, blobSize: 50_000 });

    const result = await convertImageFile(
      file,
      fake.env,
      imageSettings({ allowLargerOutput: false }),
    );

    expect(result.converted).toBe(true);
    expect(result.blob).not.toBe(file);
    expect(result.blob.size).toBeGreaterThan(file.size);
  });

  it("sends the larger converted WebP when larger output is allowed, as before (ADR-073)", async () => {
    const file = new File([PLAIN_WEBP], "photo.webp", { type: "image/webp" });
    const fake = fakeEnv({ width: 2400, height: 1200, blobSize: 50_000 });

    const result = await convertImageFile(
      file,
      fake.env,
      imageSettings({ allowLargerOutput: true }),
    );

    expect(result.converted).toBe(true);
    expect(result.blob.size).toBeGreaterThan(file.size);
  });

  it("refuses the original WebP over the server limit even when keeping it (ADR-073)", async () => {
    const file = new File([new Uint8Array(MAX_ASSET_UPLOAD_BYTES + 1)], "photo.webp", {
      type: "image/webp",
    });
    const fake = fakeEnv({
      width: 2400,
      height: 1200,
      blobSize: MAX_ASSET_UPLOAD_BYTES + 2,
    });

    const error: unknown = await convertImageFile(
      file,
      fake.env,
      imageSettings({ allowLargerOutput: false }),
    ).catch((caught) => caught);

    expect((error as Error).message).toMatch(/大きすぎます/);
    expect((error as Error).message).toMatch(/元の画像を小さくして/);
    expect((error as ImageConversionError).kind).toBe("too-large");
  });

  it("also works through toBlob when convertToBlob is unavailable", async () => {
    const file = new File(["tiny"], "icon.png", { type: "image/png" });
    const fake = fakeEnv({ width: 100, height: 100, useToBlob: true });

    const result = await convertImageFile(file, fake.env);

    expect(result.blob.type).toBe("image/webp");
  });

  it("aborts with a reason when the browser cannot output WebP", async () => {
    const file = new File(["tiny"], "icon.png", { type: "image/png" });
    const fake = fakeEnv({ width: 100, height: 100, blobType: "image/png" });

    const error: unknown = await convertImageFile(file, fake.env).catch((caught) => caught);

    expect(error).toBeInstanceOf(ImageConversionError);
    expect((error as Error).message).toMatch(/WebP 形式の画像を出力できない/);
    expect((error as Error).message).toMatch(/別のブラウザでお試し/);
    expect((error as ImageConversionError).kind).toBe("unsupported-webp");
    expect(isDeterministicConversionError(error)).toBe(true);
    expect(fake.closed()).toBe(1);
  });

  it("refuses a converted image over the server limit without sending it", async () => {
    const file = new File(["tiny"], "icon.png", { type: "image/png" });
    const fake = fakeEnv({
      width: 100,
      height: 100,
      blobSize: MAX_ASSET_UPLOAD_BYTES + 1,
    });

    const error: unknown = await convertImageFile(file, fake.env).catch((caught) => caught);

    expect((error as Error).message).toMatch(/大きすぎます/);
    expect((error as ImageConversionError).kind).toBe("too-large");
    expect(isDeterministicConversionError(error)).toBe(true);
  });

  it("reports an undecodable image instead of leaking the decoder error", async () => {
    const file = new File(["broken"], "broken.png", { type: "image/png" });
    const env: ImageConversionEnv = {
      createImageBitmap: async () => {
        throw new Error("decode failed");
      },
      createCanvas: () => {
        throw new Error("must not be called");
      },
    };

    const error: unknown = await convertImageFile(file, env).catch((caught) => caught);

    expect((error as Error).message).toMatch(/画像を読み込めませんでした/);
    expect((error as Error).message).toMatch(/別の形式で保存し直して/);
    expect((error as ImageConversionError).kind).toBe("unreadable");
    expect(isDeterministicConversionError(error)).toBe(false);
  });

  it("marks a missing canvas context as a retryable conversion failure", async () => {
    const file = new File(["tiny"], "icon.png", { type: "image/png" });
    const env: ImageConversionEnv = {
      createImageBitmap: async () => ({ width: 100, height: 100, close() {} }),
      createCanvas: (width, height) => ({
        width,
        height,
        getContext: () => null,
        convertToBlob: async () => new Blob(["x"], { type: "image/webp" }),
      }),
    };

    const error: unknown = await convertImageFile(file, env).catch((caught) => caught);

    expect(error).toBeInstanceOf(ImageConversionError);
    expect((error as Error).message).toMatch(/画像を変換できませんでした/);
    expect((error as Error).message).toMatch(/別の形式で保存し直して/);
    expect((error as ImageConversionError).kind).toBe("conversion-failed");
    expect(isDeterministicConversionError(error)).toBe(false);
  });
});
