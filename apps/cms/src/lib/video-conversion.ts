// Browser-side video conversion for editor uploads (ADR-080). `mediabunny`
// is loaded dynamically when a video is chosen, so it stays out of the
// initial bundle; the size/format decisions are pure functions so they can
// be tested without a real encoder.
import { MAX_VIDEO_UPLOAD_BYTES, scaledSize } from "@cms/api-contract/assets";
import { type CmsSettings, DEFAULT_CMS_SETTINGS } from "@cms/api-contract/schemas";

/**
 * Why a conversion failed. `unsupported-encoder` and `too-large` repeat
 * identically for the same file in the same browser, so retrying them
 * cannot help; the editor offers a retry only for the other kinds.
 */
export type VideoConversionErrorKind =
  | "unsupported-encoder"
  | "too-large"
  | "unreadable"
  | "conversion-failed"
  | "cancelled";

export class VideoConversionError extends Error {
  readonly kind: VideoConversionErrorKind;

  constructor(message: string, kind: VideoConversionErrorKind) {
    super(message);
    this.name = "VideoConversionError";
    this.kind = kind;
  }
}

/** True when the same file would fail the same way every time in this browser. */
export function isDeterministicVideoConversionError(error: unknown): boolean {
  return (
    error instanceof VideoConversionError &&
    (error.kind === "unsupported-encoder" || error.kind === "too-large")
  );
}

export function assertVideoUploadSize(bytes: number): void {
  if (bytes > MAX_VIDEO_UPLOAD_BYTES) {
    throw new VideoConversionError(
      "変換後の動画が大きすぎます（95 MB を超えているため送れません）。95 MB 以下になるよう、元の動画を短くするか画質を下げてからお試しください。",
      "too-large",
    );
  }
}

const VIDEO_EXTENSIONS = [
  ".mp4",
  ".m4v",
  ".mov",
  ".mkv",
  ".webm",
  ".ogv",
  ".mpg",
  ".mpeg",
  ".mts",
  ".m2ts",
] as const;

/**
 * A picked, pasted, or dropped video file. Browsers give some containers
 * (MKV above all) an empty MIME type, so the extension counts too; whether
 * the file can actually be read is the converter's call, not this one's.
 */
export function isVideoFile(file: { type: string; name?: string }): boolean {
  if (file.type.startsWith("video/")) {
    return true;
  }
  const name = file.name?.toLowerCase() ?? "";
  return VIDEO_EXTENSIONS.some((extension) => name.endsWith(extension));
}

export interface VideoConversionPlan {
  /** Output width in pixels: shrunk to the settings cap, never enlarged, always even (H.264). */
  width: number;
  /** Output height in pixels, keeping the source aspect ratio. */
  height: number;
  /** The frame-rate cap, set only when the source is faster than it. */
  frameRate?: number;
  /** Video bit rate in bits per second. */
  videoBitrate: number;
  /** Audio bit rate in bits per second. */
  audioBitrate: number;
  videoCodec: "avc";
  audioCodec: "aac";
}

function evenFloor(value: number): number {
  // H.264 encoders refuse odd dimensions (mediabunny throws on them), so a
  // 675px side becomes 674 rather than failing the whole conversion.
  return Math.max(2, value - (value % 2));
}

/**
 * The conversion parameters for one source, from the synced video settings
 * (ADR-041, ADR-073): shrink-only within the edge cap at the source aspect
 * ratio, cap the frame rate without touching slower sources, and encode at
 * the configured bit rates.
 */
export function planVideoConversion(
  source: { width: number; height: number; frameRate?: number | null },
  video: CmsSettings["video"] = DEFAULT_CMS_SETTINGS.video,
): VideoConversionPlan {
  const scaled = scaledSize(source.width, source.height, video.maxEdgePx);
  const frameRate =
    source.frameRate !== undefined &&
    source.frameRate !== null &&
    Number.isFinite(source.frameRate) &&
    source.frameRate > video.maxFps
      ? video.maxFps
      : undefined;
  return {
    width: evenFloor(scaled.width),
    height: evenFloor(scaled.height),
    ...(frameRate !== undefined ? { frameRate } : {}),
    videoBitrate: video.videoBitrateKbps * 1000,
    audioBitrate: video.audioBitrateKbps * 1000,
    videoCodec: "avc",
    audioCodec: "aac",
  };
}

export interface VideoConversionCallbacks {
  /** Conversion progress as a percentage (0-100). */
  onProgress?: (percent: number) => void;
  /** Receives the conversion's cancel function while it is being created. */
  registerCancel?: (cancel: () => void) => void;
}

export interface VideoConversionHandle {
  execute(): Promise<Blob>;
  cancel(): Promise<void>;
}

/**
 * The narrow slice of conversion this module needs. Keeping it structural
 * lets tests substitute a fake conversion instead of a real encoder, the
 * same reason `ImageConversionEnv` exists (ADR-070, ADR-080).
 */
export interface VideoConversionEnv {
  createConversion(
    file: File,
    video: CmsSettings["video"],
    callbacks: VideoConversionCallbacks,
  ): Promise<VideoConversionHandle>;
}

const UNREADABLE_MESSAGE =
  "動画を読み込めませんでした。対応していない形式の可能性があります。MP4 など、別の形式で保存し直してからお試しください。";

const CONVERSION_FAILED_MESSAGE =
  "動画を変換できませんでした。時間をおいてもう一度お試しください。繰り返し失敗する場合は、別の形式で保存し直してお試しください。";

function conversionFailureReason(
  conversion: {
    discardedTracks: ReadonlyArray<{ track: { type: string }; reason: string }>;
  },
  trackType: "video" | "audio",
): VideoConversionError {
  const discarded = conversion.discardedTracks.find((entry) => entry.track.type === trackType);
  if (discarded?.reason === "no_encodable_target_codec") {
    return new VideoConversionError(
      trackType === "video"
        ? "このブラウザは H.264 形式の動画を符号化できないため、アップロードできません。別のブラウザでお試しください。"
        : "このブラウザは AAC 形式の音声を符号化できないため、アップロードできません。別のブラウザでお試しください。",
      "unsupported-encoder",
    );
  }
  if (
    discarded?.reason === "undecodable_source_codec" ||
    discarded?.reason === "unknown_source_codec"
  ) {
    return new VideoConversionError(UNREADABLE_MESSAGE, "unreadable");
  }
  return new VideoConversionError(CONVERSION_FAILED_MESSAGE, "conversion-failed");
}

function defaultVideoConversionEnv(): VideoConversionEnv {
  return {
    async createConversion(file, video, callbacks) {
      // Loaded only now, when a video was actually chosen (ADR-080): the
      // initial editor bundle must not carry the converter.
      const mediabunny = await import("mediabunny");

      const input = new mediabunny.Input({
        source: new mediabunny.BlobSource(file),
        formats: mediabunny.ALL_FORMATS,
      });

      let videoTrack: Awaited<ReturnType<typeof input.getPrimaryVideoTrack>>;
      let width: number;
      let height: number;
      let sourceFrameRate: number | null = null;
      let hasAudioTrack = false;
      try {
        videoTrack = await input.getPrimaryVideoTrack();
        if (!videoTrack) {
          throw new VideoConversionError(UNREADABLE_MESSAGE, "unreadable");
        }
        [width, height] = await Promise.all([
          videoTrack.getDisplayWidth(),
          videoTrack.getDisplayHeight(),
        ]);
        hasAudioTrack = (await input.getPrimaryAudioTrack()) !== null;
      } catch (error) {
        if (error instanceof VideoConversionError) {
          throw error;
        }
        throw new VideoConversionError(UNREADABLE_MESSAGE, "unreadable");
      }

      // Frame rate is estimated from timestamps, never trusted from metadata;
      // an unmeasurable rate simply leaves the cap unset.
      try {
        const metrics = await videoTrack.computeFrameRateMetrics();
        if (
          metrics.probedPacketCount > 0 &&
          Number.isFinite(metrics.bestGuessFrameRate) &&
          metrics.bestGuessFrameRate > 0
        ) {
          sourceFrameRate = metrics.bestGuessFrameRate;
        }
      } catch {
        sourceFrameRate = null;
      }

      const plan = planVideoConversion({ width, height, frameRate: sourceFrameRate }, video);
      const output = new mediabunny.Output({
        format: new mediabunny.Mp4OutputFormat(),
        target: new mediabunny.BufferTarget(),
      });
      const conversion = await mediabunny.Conversion.init({
        input,
        output,
        tracks: "primary",
        showWarnings: false,
        video: {
          codec: plan.videoCodec,
          quality: new mediabunny.Quality({ bitrate: plan.videoBitrate }),
          forceTranscode: true,
          width: plan.width,
          height: plan.height,
          fit: "fill",
          ...(plan.frameRate !== undefined ? { frameRate: plan.frameRate } : {}),
        },
        audio: {
          codec: plan.audioCodec,
          quality: new mediabunny.Quality({ bitrate: plan.audioBitrate }),
          forceTranscode: true,
        },
      });

      // A browser that cannot encode H.264 (or AAC for a file that has audio)
      // would silently drop the track; stop before converting instead, with
      // the reason (ADR-080). A silent file simply has no audio track to lose.
      const utilizedTypes = new Set(conversion.utilizedTracks.map((track) => track.type));
      if (!conversion.isValid || !utilizedTypes.has("video")) {
        throw conversionFailureReason(conversion, "video");
      }
      if (hasAudioTrack && !utilizedTypes.has("audio")) {
        throw conversionFailureReason(conversion, "audio");
      }

      conversion.onProgress = (progress) => {
        callbacks.onProgress?.(Math.round(progress * 100));
      };
      callbacks.registerCancel?.(() => {
        void conversion.cancel().catch(() => {});
      });

      return {
        async execute() {
          await conversion.execute();
          const buffer = output.target.buffer;
          if (!buffer) {
            throw new VideoConversionError(CONVERSION_FAILED_MESSAGE, "conversion-failed");
          }
          return new Blob([buffer], { type: "video/mp4" });
        },
        async cancel() {
          await conversion.cancel();
        },
      };
    },
  };
}

export interface ConvertedVideo {
  blob: Blob;
  /** Hex SHA-256 of `blob`, sent so R2 can verify the streamed body (ADR-080). */
  sha256: string;
}

async function sha256HexOf(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function convertVideoFile(
  file: File,
  env: VideoConversionEnv = defaultVideoConversionEnv(),
  video: CmsSettings["video"] = DEFAULT_CMS_SETTINGS.video,
  callbacks: VideoConversionCallbacks = {},
): Promise<ConvertedVideo> {
  const handle = await env.createConversion(file, video, callbacks);
  let blob: Blob;
  try {
    blob = await handle.execute();
  } catch (error) {
    if (error instanceof VideoConversionError) {
      throw error;
    }
    // The converter's own cancellation error arrives by name only, because
    // importing its class here would defeat the dynamic load.
    if (error instanceof Error && error.name === "ConversionCanceledError") {
      throw new VideoConversionError("動画の変換をキャンセルしました。", "cancelled");
    }
    throw new VideoConversionError(CONVERSION_FAILED_MESSAGE, "conversion-failed");
  }
  if (blob.size === 0) {
    throw new VideoConversionError(CONVERSION_FAILED_MESSAGE, "conversion-failed");
  }
  assertVideoUploadSize(blob.size);
  return { blob, sha256: await sha256HexOf(blob) };
}
