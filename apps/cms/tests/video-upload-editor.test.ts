// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { CMS_CONTENT_SHA256_HEADER } from "@cms/api-contract/schemas";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import {
  type VideoConversionCallbacks,
  type VideoConversionEnv,
  VideoConversionError,
} from "@/lib/video-conversion";
import {
  createFakeClient,
  FAST_TIMINGS,
  jsonOk,
  makeDoc,
  mountEditor,
  wait,
} from "./editor-harness";

// The DOM environment has no WebCodecs encoder, so the conversion is
// replaced with a fake behind VideoConversionEnv, and the upload transport
// with a fake XHR — the same seams the image flow uses (ADR-070, ADR-080).
class FakeXhr {
  static instances: FakeXhr[] = [];
  upload: {
    onprogress:
      | ((event: { loaded: number; total: number; lengthComputable: boolean }) => void)
      | null;
  } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  withCredentials = false;
  status = 0;
  responseText = "";
  method = "";
  url = "";
  headers = new Map<string, string>();
  sentBody: Blob | null = null;

  constructor() {
    FakeXhr.instances.push(this);
  }
  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }
  send(body?: Blob): void {
    this.sentBody = body ?? null;
  }
  abort(): void {
    this.onabort?.();
  }
  respond(status: number, body: unknown): void {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}

interface FakeVideoConverter {
  env: VideoConversionEnv;
  /** Resolves a deferred conversion with the given blob (default: the fake MP4). */
  finish: (blob?: Blob) => void;
  cancelled: () => boolean;
  createCalls: () => number;
}

function fakeVideoEnv(
  options: { deferred?: boolean; failWith?: Error; blob?: Blob } = {},
): FakeVideoConverter {
  const defaultBlob = () => options.blob ?? new Blob(["converted-mp4"], { type: "video/mp4" });
  let resolveExecute: ((blob: Blob) => void) | undefined;
  let rejectExecute: ((error: Error) => void) | undefined;
  let wasCancelled = false;
  let calls = 0;

  const canceledError = () => {
    const error = new Error("conversion canceled");
    error.name = "ConversionCanceledError";
    return error;
  };

  const env: VideoConversionEnv = {
    async createConversion(_file, _video, callbacks: VideoConversionCallbacks) {
      calls += 1;
      if (options.failWith) {
        throw options.failWith;
      }
      const handle = {
        async execute(): Promise<Blob> {
          callbacks.onProgress?.(50);
          if (!options.deferred) {
            return defaultBlob();
          }
          return new Promise<Blob>((resolve, reject) => {
            resolveExecute = resolve;
            rejectExecute = reject;
          });
        },
        async cancel(): Promise<void> {
          wasCancelled = true;
          rejectExecute?.(canceledError());
        },
      };
      callbacks.registerCancel?.(() => {
        void handle.cancel();
      });
      return handle;
    },
  };

  return {
    env,
    finish: (blob) => resolveExecute?.(blob ?? defaultBlob()),
    cancelled: () => wasCancelled,
    createCalls: () => calls,
  };
}

afterEach(async () => {
  await wait(0);
  vi.unstubAllGlobals();
  FakeXhr.instances = [];
});

async function waitForXhr(index: number): Promise<FakeXhr> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const xhr = FakeXhr.instances[index];
    if (xhr) {
      return xhr;
    }
    await act(() => wait(10));
  }
  throw new Error(`upload request ${index} never started`);
}

async function waitUntil(check: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) {
      return;
    }
    await act(() => wait(10));
  }
  throw new Error(`${description} never happened`);
}

function jobRow(host: HTMLElement, fileName: string): HTMLDivElement {
  const row = [...host.querySelectorAll("span")]
    .find((span) => span.textContent === fileName)
    ?.closest("div");
  if (!row) {
    throw new Error(`job row for ${fileName} never appeared`);
  }
  return row as HTMLDivElement;
}

function buttonInRow(row: HTMLElement, text: string): HTMLButtonElement {
  const button = [...row.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === text,
  );
  if (!button) {
    throw new Error(`"${text}" button never appeared in the row`);
  }
  return button;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function mountWithFakeVideo(id: string, converter: FakeVideoConverter) {
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  await clearUnsyncedChange(id);
  const remote = makeDoc({ id });
  const { client } = createFakeClient(async (input) =>
    jsonOk(
      makeDoc({
        id,
        body: String(input.body),
        frontmatterRaw: String(input.frontmatterRaw),
        revision: "rev-2",
      }),
    ),
  );
  const mounted = await mountEditor({
    articleId: id,
    articleType: "blog",
    remote,
    client,
    videoConversionEnv: converter.env,
    syncTimings: FAST_TIMINGS,
  });
  await act(async () => {
    mounted.view.dispatch({ selection: { anchor: 9 } });
  });
  return mounted;
}

function selectVideoFile(host: HTMLElement, file: File) {
  const input = host.querySelector<HTMLInputElement>('input[aria-label="動画をアップロード"]');
  if (!input) {
    throw new Error("video file input never appeared");
  }
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function dropFiles(view: { contentDOM: HTMLElement }, files: File[]) {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { files } });
  Object.defineProperties(event, {
    clientX: { value: 0 },
    clientY: { value: 0 },
  });
  view.contentDOM.dispatchEvent(event);
}

describe("editor video upload (ADR-080)", () => {
  it("converts a selected video with progress, uploads it as MP4 with its hash, and inserts ![[...mp4]]", async () => {
    const id = "blog/video-upload.md";
    const converter = fakeVideoEnv({ deferred: true });
    const { view, host } = await mountWithFakeVideo(id, converter);

    await act(async () => {
      selectVideoFile(host, new File(["source"], "clip.mov", { type: "video/quicktime" }));
    });
    await waitUntil(
      () => jobRow(host, "clip.mov").textContent?.includes("変換中…50%") ?? false,
      "converting row with progress",
    );
    expect(converter.createCalls()).toBe(1);

    await act(async () => {
      converter.finish();
    });
    const xhr = await waitForXhr(0);

    expect(xhr.method).toBe("POST");
    expect(xhr.url).toContain(`/api/assets?articleId=${encodeURIComponent(id)}`);
    expect(xhr.headers.get("Content-Type")).toBe("video/mp4");
    expect(xhr.headers.get("Idempotency-Key")).toBeTruthy();
    expect(xhr.headers.get(CMS_CONTENT_SHA256_HEADER)).toBe(
      await sha256Hex(new TextEncoder().encode("converted-mp4")),
    );
    expect(host.textContent).toContain("アップロード中");

    await act(async () => {
      xhr.respond(201, { data: { key: "assets/clip-123.mp4" } });
    });
    await act(() => wait(30));

    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文![[clip-123.mp4]]\n");
    expect(host.textContent).toContain("完了");
  });

  it("converts a dropped video and inserts its reference at the drop fallback position", async () => {
    const id = "blog/video-drop.md";
    const converter = fakeVideoEnv();
    const { view, host } = await mountWithFakeVideo(id, converter);

    await act(async () => {
      dropFiles(view, [new File(["source"], "drop.webm", { type: "video/webm" })]);
    });
    const xhr = await waitForXhr(0);
    expect(xhr.headers.get("Content-Type")).toBe("video/mp4");

    await act(async () => {
      xhr.upload.onprogress?.({ loaded: 50, total: 100, lengthComputable: true });
    });
    expect(jobRow(host, "drop.webm").textContent).toContain("アップロード中…50%");

    await act(async () => {
      xhr.respond(201, { data: { key: "assets/drop-456.mp4" } });
    });
    await act(() => wait(30));

    expect(view.state.doc.toString()).toContain("![[drop-456.mp4]]");
  });

  it("cancels a conversion in flight and never sends the file", async () => {
    const id = "blog/video-cancel.md";
    const converter = fakeVideoEnv({ deferred: true });
    const { view, host } = await mountWithFakeVideo(id, converter);

    await act(async () => {
      selectVideoFile(host, new File(["source"], "slow.mp4", { type: "video/mp4" }));
    });
    await waitUntil(
      () => jobRow(host, "slow.mp4").textContent?.includes("変換中") ?? false,
      "converting row",
    );

    await act(async () => {
      buttonInRow(jobRow(host, "slow.mp4"), "キャンセル").click();
    });
    await act(() => wait(50));

    expect(converter.cancelled()).toBe(true);
    expect(FakeXhr.instances).toHaveLength(0);
    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文\n");
    expect(jobRow(host, "slow.mp4").textContent).toContain("キャンセルしました");
  });

  it("shows why conversion stopped when the browser cannot encode H.264, with no retry", async () => {
    const id = "blog/video-no-encoder.md";
    const converter = fakeVideoEnv({
      failWith: new VideoConversionError(
        "このブラウザは H.264 形式の動画を符号化できないため、アップロードできません。",
        "unsupported-encoder",
      ),
    });
    const { view, host } = await mountWithFakeVideo(id, converter);

    await act(async () => {
      selectVideoFile(host, new File(["source"], "clip.mp4", { type: "video/mp4" }));
    });
    await waitUntil(
      () => jobRow(host, "clip.mp4").textContent?.includes("符号化できない") ?? false,
      "unsupported-encoder row",
    );

    const row = jobRow(host, "clip.mp4");
    expect([...row.querySelectorAll("button")].map((button) => button.textContent)).not.toContain(
      "再試行",
    );
    expect(FakeXhr.instances).toHaveLength(0);
    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文\n");
  });

  it("refuses a converted video over the size limit without sending it", async () => {
    const id = "blog/video-too-large.md";
    const converter = fakeVideoEnv({
      blob: new Blob([new Uint8Array(95_000_001)], { type: "video/mp4" }),
    });
    const { view, host } = await mountWithFakeVideo(id, converter);

    await act(async () => {
      selectVideoFile(host, new File(["source"], "big.mp4", { type: "video/mp4" }));
    });
    await waitUntil(
      () => jobRow(host, "big.mp4").textContent?.includes("大きすぎます") ?? false,
      "too-large row",
    );

    const row = jobRow(host, "big.mp4");
    expect([...row.querySelectorAll("button")].map((button) => button.textContent)).not.toContain(
      "再試行",
    );
    expect(FakeXhr.instances).toHaveLength(0);
    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文\n");
  });
});
