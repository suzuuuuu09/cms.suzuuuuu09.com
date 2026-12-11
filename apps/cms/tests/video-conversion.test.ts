import { MAX_VIDEO_UPLOAD_BYTES } from "@cms/api-contract/assets";
import { type CmsSettings, DEFAULT_CMS_SETTINGS } from "@cms/api-contract/schemas";
import { describe, expect, it } from "vite-plus/test";
import {
  assertVideoUploadSize,
  convertVideoFile,
  isDeterministicVideoConversionError,
  isVideoFile,
  planVideoConversion,
  type VideoConversionEnv,
  VideoConversionError,
} from "@/lib/video-conversion";
import { sha256Hex } from "./test-utils";

function videoSettings(overrides: Partial<CmsSettings["video"]> = {}): CmsSettings["video"] {
  return { ...DEFAULT_CMS_SETTINGS.video, ...overrides };
}

describe("planVideoConversion (ADR-080)", () => {
  it("shrinks only over the edge cap, keeping the ratio and even dimensions for H.264", () => {
    // 1920x1080 at a 1200px cap is 1200x675; 675 is odd, so it rounds down.
    expect(planVideoConversion({ width: 1920, height: 1080 })).toMatchObject({
      width: 1200,
      height: 674,
    });
    expect(planVideoConversion({ width: 800, height: 2400 })).toMatchObject({
      width: 400,
      height: 1200,
    });
  });

  it("never enlarges and rounds an odd fitting size down to even", () => {
    expect(planVideoConversion({ width: 800, height: 600 })).toMatchObject({
      width: 800,
      height: 600,
    });
    expect(planVideoConversion({ width: 801, height: 601 })).toMatchObject({
      width: 800,
      height: 600,
    });
    expect(planVideoConversion({ width: 100, height: 50 })).toMatchObject({
      width: 100,
      height: 50,
    });
  });

  it("uses the configured edge cap instead of the default", () => {
    expect(
      planVideoConversion({ width: 1920, height: 1080 }, videoSettings({ maxEdgePx: 640 })),
    ).toMatchObject({ width: 640, height: 360 });
    expect(
      planVideoConversion({ width: 1920, height: 1080 }, videoSettings({ maxEdgePx: 3840 })),
    ).toMatchObject({ width: 1920, height: 1080 });
  });

  it("caps the frame rate only when the source is faster than the cap", () => {
    expect(planVideoConversion({ width: 1280, height: 720, frameRate: 120 })).toMatchObject({
      frameRate: 60,
    });
    expect(planVideoConversion({ width: 1280, height: 720, frameRate: 30 })).not.toHaveProperty(
      "frameRate",
    );
    expect(planVideoConversion({ width: 1280, height: 720, frameRate: 60 })).not.toHaveProperty(
      "frameRate",
    );
    expect(planVideoConversion({ width: 1280, height: 720, frameRate: null })).not.toHaveProperty(
      "frameRate",
    );
    expect(planVideoConversion({ width: 1280, height: 720 })).not.toHaveProperty("frameRate");
  });

  it("uses the configured frame-rate cap", () => {
    expect(
      planVideoConversion(
        { width: 1280, height: 720, frameRate: 90 },
        videoSettings({ maxFps: 24 }),
      ),
    ).toMatchObject({ frameRate: 24 });
  });

  it("passes the configured bit rates through in bits per second, as AVC/AAC", () => {
    expect(planVideoConversion({ width: 1280, height: 720 })).toMatchObject({
      videoBitrate: 2_000_000,
      audioBitrate: 32_000,
      videoCodec: "avc",
      audioCodec: "aac",
    });
    expect(
      planVideoConversion(
        { width: 1280, height: 720 },
        videoSettings({ videoBitrateKbps: 5000, audioBitrateKbps: 128 }),
      ),
    ).toMatchObject({ videoBitrate: 5_000_000, audioBitrate: 128_000 });
  });
});

describe("isVideoFile (ADR-080)", () => {
  it("accepts video MIME types", () => {
    expect(isVideoFile({ type: "video/mp4", name: "clip.mp4" })).toBe(true);
    expect(isVideoFile({ type: "video/quicktime", name: "clip.mov" })).toBe(true);
    expect(isVideoFile({ type: "video/webm", name: "clip.webm" })).toBe(true);
  });

  it("accepts known containers whose MIME type browsers leave empty", () => {
    expect(isVideoFile({ type: "", name: "clip.mkv" })).toBe(true);
    expect(isVideoFile({ type: "", name: "CLIP.MOV" })).toBe(true);
  });

  it("leaves images and other files alone", () => {
    expect(isVideoFile({ type: "image/png", name: "photo.png" })).toBe(false);
    expect(isVideoFile({ type: "text/plain", name: "memo.txt" })).toBe(false);
    expect(isVideoFile({ type: "", name: "archive.zip" })).toBe(false);
  });
});

describe("assertVideoUploadSize", () => {
  it("rejects only what the server would refuse as too large", () => {
    expect(() => assertVideoUploadSize(MAX_VIDEO_UPLOAD_BYTES)).not.toThrow();
    expect(() => assertVideoUploadSize(MAX_VIDEO_UPLOAD_BYTES + 1)).toThrow(VideoConversionError);
    expect(() => assertVideoUploadSize(MAX_VIDEO_UPLOAD_BYTES + 1)).toThrow(/大きすぎます/);
  });

  it("marks an oversized result as a deterministic failure", () => {
    let caught: unknown;
    try {
      assertVideoUploadSize(MAX_VIDEO_UPLOAD_BYTES + 1);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(VideoConversionError);
    expect((caught as VideoConversionError).kind).toBe("too-large");
    expect((caught as Error).message).toMatch(/元の動画を短くするか画質を下げて/);
    expect(isDeterministicVideoConversionError(caught)).toBe(true);
  });
});

describe("convertVideoFile with an injected converter", () => {
  const file = new File(["source"], "clip.mov", { type: "video/quicktime" });

  it("returns the converted blob with the SHA-256 the upload must declare", async () => {
    const progress: number[] = [];
    const env: VideoConversionEnv = {
      async createConversion(_file, video, callbacks) {
        expect(video).toEqual(videoSettings());
        return {
          async execute() {
            callbacks.onProgress?.(42);
            return new Blob(["converted-mp4"], { type: "video/mp4" });
          },
          async cancel() {},
        };
      },
    };

    const result = await convertVideoFile(file, env, videoSettings(), {
      onProgress: (percent) => progress.push(percent),
    });

    expect(progress).toEqual([42]);
    expect(result.blob.type).toBe("video/mp4");
    expect(result.sha256).toBe(await sha256Hex(new TextEncoder().encode("converted-mp4")));
  });

  it("registers the conversion's cancel function with the caller", async () => {
    let registered: (() => void) | undefined;
    let cancelled = false;
    const env: VideoConversionEnv = {
      async createConversion(_file, _video, callbacks) {
        callbacks.registerCancel?.(() => {
          cancelled = true;
        });
        return {
          async execute() {
            registered?.();
            return new Blob(["x"], { type: "video/mp4" });
          },
          async cancel() {
            cancelled = true;
          },
        };
      },
    };

    await convertVideoFile(file, env, videoSettings(), {
      registerCancel: (cancel) => {
        registered = cancel;
      },
    });

    expect(cancelled).toBe(true);
  });

  it("maps the converter's cancellation error to a cancelled failure", async () => {
    const env: VideoConversionEnv = {
      async createConversion() {
        return {
          async execute() {
            const error = new Error("canceled");
            error.name = "ConversionCanceledError";
            throw error;
          },
          async cancel() {},
        };
      },
    };

    const error: unknown = await convertVideoFile(file, env).catch((caught) => caught);

    expect(error).toBeInstanceOf(VideoConversionError);
    expect((error as VideoConversionError).kind).toBe("cancelled");
    expect(isDeterministicVideoConversionError(error)).toBe(false);
  });

  it("passes an unsupported-encoder failure through untouched", async () => {
    const env: VideoConversionEnv = {
      async createConversion() {
        throw new VideoConversionError(
          "このブラウザは H.264 形式の動画を符号化できないため、アップロードできません。",
          "unsupported-encoder",
        );
      },
    };

    const error: unknown = await convertVideoFile(file, env).catch((caught) => caught);

    expect(error).toBeInstanceOf(VideoConversionError);
    expect((error as Error).message).toMatch(/H\.264/);
    expect(isDeterministicVideoConversionError(error)).toBe(true);
  });

  it("refuses a converted video over the server limit without hashing it for upload", async () => {
    const env: VideoConversionEnv = {
      async createConversion() {
        return {
          async execute() {
            return new Blob([new Uint8Array(MAX_VIDEO_UPLOAD_BYTES + 1)], {
              type: "video/mp4",
            });
          },
          async cancel() {},
        };
      },
    };

    const error: unknown = await convertVideoFile(file, env).catch((caught) => caught);

    expect(error).toBeInstanceOf(VideoConversionError);
    expect((error as Error).message).toMatch(/元の動画を短くするか画質を下げて/);
    expect((error as VideoConversionError).kind).toBe("too-large");
  });

  it("tells the user the next step when conversion itself fails", async () => {
    const env: VideoConversionEnv = {
      async createConversion() {
        return {
          async execute() {
            throw new Error("encoder exploded");
          },
          async cancel() {},
        };
      },
    };

    const error: unknown = await convertVideoFile(file, env).catch((caught) => caught);

    expect(error).toBeInstanceOf(VideoConversionError);
    expect((error as Error).message).toMatch(/動画を変換できませんでした/);
    expect((error as Error).message).toMatch(/別の形式で保存し直して/);
    expect((error as VideoConversionError).kind).toBe("conversion-failed");
  });
});
