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
  MAX_ASSET_UPLOAD_BYTES,
  scaledSize,
} from "@/lib/image-conversion";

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
});

describe("assertUploadSize", () => {
  it("rejects only what the server would refuse as too large", () => {
    expect(() => assertUploadSize(MAX_ASSET_UPLOAD_BYTES)).not.toThrow();
    expect(() => assertUploadSize(MAX_ASSET_UPLOAD_BYTES + 1)).toThrow(ImageConversionError);
    expect(() => assertUploadSize(MAX_ASSET_UPLOAD_BYTES + 1)).toThrow(/大きすぎます/);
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
          ? { toBlob: (callback: (blob: Blob | null) => void) => callback(makeBlob()) }
          : { convertToBlob: async () => makeBlob() }),
      };
      return canvas;
    },
  };

  return { env, canvases, drawn, closed: () => closes };
}

describe("convertImageFile", () => {
  it("sends a fitting WebP original unchanged without touching a canvas", async () => {
    const file = new File(["original"], "photo.webp", { type: "image/webp" });
    const fake = fakeEnv({ width: 800, height: 600 });

    const result = await convertImageFile(file, fake.env);

    expect(result.converted).toBe(false);
    expect(result.blob).toBe(file);
    expect(fake.canvases).toEqual([]);
    expect(fake.closed()).toBe(1);
  });

  it("shrinks a large WebP on a canvas sized to the long edge", async () => {
    const file = new File(["original"], "photo.webp", { type: "image/webp" });
    const fake = fakeEnv({ width: 2400, height: 1200 });

    const result = await convertImageFile(file, fake.env);

    expect(result.converted).toBe(true);
    expect(result.blob.type).toBe("image/webp");
    expect(fake.canvases).toEqual([{ width: 1200, height: 600 }]);
    expect(fake.drawn).toEqual([{ width: 1200, height: 600 }]);
    expect(fake.closed()).toBe(1);
  });

  it("sends the converted PNG even when it ends up larger than the original", async () => {
    const file = new File(["tiny"], "icon.png", { type: "image/png" });
    const fake = fakeEnv({ width: 100, height: 100, blobSize: 50_000 });

    const result = await convertImageFile(file, fake.env);

    expect(result.converted).toBe(true);
    expect(result.blob.size).toBeGreaterThan(file.size);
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

    await expect(convertImageFile(file, fake.env)).rejects.toThrow(ImageConversionError);
    await expect(convertImageFile(file, fake.env)).rejects.toThrow(/WebP 形式の画像を出力できない/);
    expect(fake.closed()).toBe(2);
  });

  it("refuses a converted image over the server limit without sending it", async () => {
    const file = new File(["tiny"], "icon.png", { type: "image/png" });
    const fake = fakeEnv({
      width: 100,
      height: 100,
      blobSize: MAX_ASSET_UPLOAD_BYTES + 1,
    });

    await expect(convertImageFile(file, fake.env)).rejects.toThrow(/大きすぎます/);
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

    await expect(convertImageFile(file, env)).rejects.toThrow(/画像を読み込めませんでした/);
  });
});
