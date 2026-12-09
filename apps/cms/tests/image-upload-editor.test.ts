// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import {
  createFakeClient,
  FAST_TIMINGS,
  jsonOk,
  makeDoc,
  mountEditor,
  wait,
} from "./editor-harness";

// The DOM environment has no real image decoding or canvas, so the
// conversion inputs and the upload transport are replaced with fakes
// (ADR-070 keeps them behind narrow interfaces for exactly this).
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

class FakeOffscreenCanvas {
  constructor(
    public width: number,
    public height: number,
  ) {}
  getContext() {
    return { drawImage() {} };
  }
  convertToBlob() {
    return Promise.resolve(new Blob(["converted-webp"], { type: "image/webp" }));
  }
}

afterEach(async () => {
  await wait(0);
  vi.unstubAllGlobals();
  FakeXhr.instances = [];
});

function stubImagePlatform() {
  vi.stubGlobal("createImageBitmap", async () => ({
    width: 100,
    height: 100,
    close() {},
  }));
  vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
}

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

function pastePng(view: { contentDOM: HTMLElement }, name = "photo.png") {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { files: [new File(["png-bytes"], name, { type: "image/png" })] },
  });
  view.contentDOM.dispatchEvent(event);
}

async function mountWithFakeUpload(id: string) {
  stubImagePlatform();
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
    syncTimings: FAST_TIMINGS,
  });
  // Cursor right after 本文 in "# 見出し\n\n本文\n".
  await act(async () => {
    mounted.view.dispatch({ selection: { anchor: 9 } });
  });
  return mounted;
}

describe("editor image upload (ADR-070)", () => {
  it("inserts the reference at the mapped start position after a paste upload", async () => {
    const id = "blog/image-upload.md";
    const { view, host } = await mountWithFakeUpload(id);

    await act(async () => {
      pastePng(view);
    });
    const xhr = await waitForXhr(0);

    expect(xhr.method).toBe("POST");
    expect(xhr.url).toContain(`/api/assets?articleId=${encodeURIComponent(id)}`);
    expect(xhr.headers.get("Content-Type")).toBe("image/webp");
    expect(xhr.headers.get("Idempotency-Key")).toBeTruthy();
    expect(host.textContent).toContain("アップロード中");

    // Typing before the insert point while the upload runs must not move
    // where the reference lands.
    await act(async () => {
      view.dispatch({ changes: { from: 0, to: 0, insert: "前：" }, selection: { anchor: 2 } });
    });
    await act(async () => {
      xhr.respond(201, { data: { key: "assets/autosync-123.webp" } });
    });
    await act(() => wait(30));

    expect(view.state.doc.toString()).toBe("前：# 見出し\n\n本文![[autosync-123.webp]]\n");
    // The caret stayed where the typing left it instead of jumping to the
    // insert point when the upload finished.
    expect(view.state.selection.main.head).toBe(2);
    expect(host.textContent).toContain("完了");
  });

  it("inserts nothing on cancel, then inserts on a same-key retry", async () => {
    const id = "blog/image-upload-retry.md";
    const { view, host } = await mountWithFakeUpload(id);

    await act(async () => {
      pastePng(view, "retry.png");
    });
    const xhr = await waitForXhr(0);
    const firstKey = xhr.headers.get("Idempotency-Key");

    // The duplicate dialog has a キャンセル button too, so pick the one in
    // this upload's status row.
    const jobRow = [...host.querySelectorAll("span")]
      .find((span) => span.textContent === "retry.png")
      ?.closest("div");
    const cancelButton = [...(jobRow?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "キャンセル",
    );
    await act(async () => {
      cancelButton?.click();
    });
    await act(() => wait(30));

    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文\n");
    expect(host.textContent).toContain("キャンセルしました");

    const retryButton = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "再試行",
    );
    await act(async () => {
      retryButton?.click();
    });
    const retryXhr = await waitForXhr(1);
    expect(retryXhr.headers.get("Idempotency-Key")).toBe(firstKey);

    await act(async () => {
      retryXhr.respond(200, { data: { key: "assets/retry-1.webp" } });
    });
    await act(() => wait(30));

    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文![[retry-1.webp]]\n");
  });
});
