// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import {
  cleanups,
  createFakeClient,
  FAST_TIMINGS,
  holdArticleLock,
  jsonOk,
  makeDoc,
  mountEditor,
} from "./editor-harness";
import { wait, waitFor } from "./test-utils";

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

function makeFakeOffscreenCanvas(convertToBlob?: () => Promise<Blob>) {
  return class FakeOffscreenCanvasInstance {
    constructor(
      public width: number,
      public height: number,
    ) {}
    getContext() {
      return { drawImage() {} };
    }
    convertToBlob() {
      return convertToBlob
        ? convertToBlob()
        : Promise.resolve(new Blob(["converted-webp"], { type: "image/webp" }));
    }
  };
}

const FakeOffscreenCanvas = makeFakeOffscreenCanvas();

afterEach(async () => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  await wait(0);
  vi.unstubAllGlobals();
  FakeXhr.instances = [];
});

async function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await wait(20);
  });
}

interface StubImagePlatformOptions {
  createImageBitmap?: () => Promise<{ width: number; height: number; close(): void }>;
  convertToBlob?: () => Promise<Blob>;
}

function stubImagePlatform(options: StubImagePlatformOptions = {}) {
  vi.stubGlobal(
    "createImageBitmap",
    options.createImageBitmap ??
      (async () => ({
        width: 100,
        height: 100,
        close() {},
      })),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    options.convertToBlob ? makeFakeOffscreenCanvas(options.convertToBlob) : FakeOffscreenCanvas,
  );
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

function pasteFiles(view: { contentDOM: HTMLElement }, files: File[]) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { files } });
  view.contentDOM.dispatchEvent(event);
}

function pastePng(view: { contentDOM: HTMLElement }, name = "photo.png") {
  pasteFiles(view, [new File(["png-bytes"], name, { type: "image/png" })]);
}

function jobRow(host: HTMLElement, fileName: string): HTMLDivElement {
  const row = [...host.querySelectorAll("span")]
    .find((span) => span.textContent === fileName)
    ?.closest("div")?.parentElement;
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

async function mountWithFakeUpload(id: string, stubOptions: StubImagePlatformOptions = {}) {
  stubImagePlatform(stubOptions);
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

    await act(async () => {
      view.dispatch({ changes: { from: 0, to: 0, insert: "前：" }, selection: { anchor: 2 } });
    });
    await act(async () => {
      xhr.respond(201, { data: { key: "assets/autosync-123.webp" } });
    });
    await act(() => wait(30));

    expect(view.state.doc.toString()).toBe("前：# 見出し\n\n本文![[autosync-123.webp]]\n");
    expect(view.state.selection.main.head).toBe(2);
    expect(host.textContent).toContain("完了（本文に挿入済み）");
  });

  it("inserts nothing on cancel, then inserts on a same-key retry", async () => {
    const id = "blog/image-upload-retry.md";
    const { view, host } = await mountWithFakeUpload(id);

    await act(async () => {
      pastePng(view, "retry.png");
    });
    const xhr = await waitForXhr(0);
    const firstKey = xhr.headers.get("Idempotency-Key");

    const jobRow = [...host.querySelectorAll("span")]
      .find((span) => span.textContent === "retry.png")
      ?.closest("div")?.parentElement;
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

  it("shows a queued file as waiting and cancels it without converting", async () => {
    const id = "blog/image-waiting-cancel.md";
    let bitmapCalls = 0;
    const { view, host } = await mountWithFakeUpload(id, {
      createImageBitmap: async () => {
        bitmapCalls += 1;
        return { width: 100, height: 100, close() {} };
      },
    });

    await act(async () => {
      pasteFiles(view, [
        new File(["a"], "first.png", { type: "image/png" }),
        new File(["b"], "second.png", { type: "image/png" }),
      ]);
    });
    await waitForXhr(0);

    const secondRow = jobRow(host, "second.png");
    expect(secondRow.textContent).toContain("待機中");
    await act(async () => {
      buttonInRow(secondRow, "キャンセル").click();
    });
    await act(() => wait(20));
    expect(jobRow(host, "second.png").textContent).toContain("キャンセルしました");

    await act(async () => {
      FakeXhr.instances[0]?.respond(201, { data: { key: "assets/first-1.webp" } });
    });
    await act(() => wait(50));

    expect(bitmapCalls).toBe(1);
    expect(FakeXhr.instances).toHaveLength(1);
    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文![[first-1.webp]]\n");
  });

  it("cancels while converting and never sends the file", async () => {
    const id = "blog/image-converting-cancel.md";
    let resolveBitmap: (bitmap: {
      width: number;
      height: number;
      close(): void;
    }) => void = () => {};
    const bitmapReady = new Promise<{ width: number; height: number; close(): void }>((resolve) => {
      resolveBitmap = resolve;
    });
    const { view, host } = await mountWithFakeUpload(id, {
      createImageBitmap: () => bitmapReady,
    });

    await act(async () => {
      pastePng(view, "slow.png");
    });
    await waitFor(
      () => jobRow(host, "slow.png").textContent?.includes("変換中") ?? false,
      "converting row",
    );

    await act(async () => {
      buttonInRow(jobRow(host, "slow.png"), "キャンセル").click();
    });
    await act(async () => {
      resolveBitmap({ width: 100, height: 100, close() {} });
    });
    await act(() => wait(50));

    expect(FakeXhr.instances).toHaveLength(0);
    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文\n");
    expect(jobRow(host, "slow.png").textContent).toContain("キャンセルしました");
  });

  it("retries a transient conversion failure from conversion", async () => {
    const id = "blog/image-flaky-convert.md";
    let attempts = 0;
    const { view, host } = await mountWithFakeUpload(id, {
      createImageBitmap: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("decode failed");
        }
        return { width: 100, height: 100, close() {} };
      },
    });

    await act(async () => {
      pastePng(view, "flaky.png");
    });
    await waitFor(
      () =>
        [...jobRow(host, "flaky.png").querySelectorAll("button")].some(
          (button) => button.textContent === "再試行",
        ),
      "retry button for the failed conversion",
    );
    expect(jobRow(host, "flaky.png").textContent).toContain("画像を読み込めませんでした");

    await act(async () => {
      buttonInRow(jobRow(host, "flaky.png"), "再試行").click();
    });
    const xhr = await waitForXhr(0);
    expect(attempts).toBe(2);

    await act(async () => {
      xhr.respond(201, { data: { key: "assets/flaky-1.webp" } });
    });
    await act(() => wait(30));

    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文![[flaky-1.webp]]\n");
  });

  it("offers no retry when the browser cannot output WebP", async () => {
    const id = "blog/image-no-webp.md";
    const { view, host } = await mountWithFakeUpload(id, {
      convertToBlob: async () => new Blob(["png-instead"], { type: "image/png" }),
    });

    await act(async () => {
      pastePng(view, "safari.png");
    });
    await waitFor(
      () =>
        jobRow(host, "safari.png").textContent?.includes("WebP 形式の画像を出力できない") ?? false,
      "WebP failure row",
    );

    const row = jobRow(host, "safari.png");
    expect([...row.querySelectorAll("button")].map((button) => button.textContent)).not.toContain(
      "再試行",
    );
    expect(FakeXhr.instances).toHaveLength(0);
    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文\n");

    await act(async () => {
      buttonInRow(row, "閉じる").click();
    });
    expect(host.textContent).not.toContain("safari.png");
  });

  it("retries through the queue behind a running job, and only once", async () => {
    const id = "blog/image-retry-queue.md";
    const { view, host } = await mountWithFakeUpload(id);

    await act(async () => {
      pastePng(view, "retry-a.png");
    });
    const firstXhr = await waitForXhr(0);
    const firstKey = firstXhr.headers.get("Idempotency-Key");

    await act(async () => {
      buttonInRow(jobRow(host, "retry-a.png"), "キャンセル").click();
    });
    await act(() => wait(30));

    await act(async () => {
      pastePng(view, "busy-b.png");
    });
    const busyXhr = await waitForXhr(1);

    await act(async () => {
      const retry = buttonInRow(jobRow(host, "retry-a.png"), "再試行");
      retry.click();
      retry.click();
    });
    await act(() => wait(30));

    expect(FakeXhr.instances).toHaveLength(2);
    expect(jobRow(host, "retry-a.png").textContent).toContain("待機中");

    await act(async () => {
      busyXhr.respond(201, { data: { key: "assets/busy-b-1.webp" } });
    });
    const retryXhr = await waitForXhr(2);
    expect(retryXhr.headers.get("Idempotency-Key")).toBe(firstKey);

    await act(async () => {
      retryXhr.respond(200, { data: { key: "assets/retry-a-1.webp" } });
    });
    await act(() => wait(50));

    expect(FakeXhr.instances).toHaveLength(3);
    const doc = view.state.doc.toString();
    expect(doc.indexOf("![[busy-b-1.webp]]")).toBeGreaterThan(-1);
    expect(doc.indexOf("![[retry-a-1.webp]]")).toBeGreaterThan(doc.indexOf("![[busy-b-1.webp]]"));
  });

  it("stops the queue on unmount so later files never convert or upload", async () => {
    const id = "blog/image-unmount.md";
    let bitmapCalls = 0;
    const { view, host, close } = await mountWithFakeUpload(id, {
      createImageBitmap: async () => {
        bitmapCalls += 1;
        return { width: 100, height: 100, close() {} };
      },
    });

    await act(async () => {
      pasteFiles(view, [
        new File(["a"], "first.png", { type: "image/png" }),
        new File(["b"], "second.png", { type: "image/png" }),
      ]);
    });
    await waitForXhr(0);
    expect(bitmapCalls).toBe(1);
    expect(jobRow(host, "second.png").textContent).toContain("待機中");

    const cleanupIndex = cleanups.indexOf(close);
    if (cleanupIndex >= 0) {
      cleanups.splice(cleanupIndex, 1);
    }
    await close();
    await act(() => wait(50));

    expect(bitmapCalls).toBe(1);
    expect(FakeXhr.instances).toHaveLength(1);
  });

  it("offers no retry after a 409 conflict, because the same key cannot succeed", async () => {
    const id = "blog/image-conflict.md";
    const { view, host } = await mountWithFakeUpload(id);

    await act(async () => {
      pastePng(view, "conflict.png");
    });
    const xhr = await waitForXhr(0);
    await act(async () => {
      xhr.respond(409, { error: { code: "ASSET_CONFLICT", message: "conflict" } });
    });
    await waitFor(
      () => jobRow(host, "conflict.png").textContent?.includes("競合しました") ?? false,
      "conflict failure row",
    );

    const row = jobRow(host, "conflict.png");
    expect(row.textContent).toContain("このまま再試行しても完了しません");
    expect(row.textContent).toContain("ファイルを選び直して");
    expect([...row.querySelectorAll("button")].map((button) => button.textContent)).not.toContain(
      "再試行",
    );
    expect([...row.querySelectorAll("button")].map((button) => button.textContent)).toContain(
      "閉じる",
    );
  });

  it("keeps a stored file that could not be inserted, then inserts it on request", async () => {
    const id = "blog/image-code-insert.md";
    stubImagePlatform();
    await clearUnsyncedChange(id);
    const body = "# 見出し\n\n```\ncode\n```\nコメント\n";
    const remote = makeDoc({ id, body });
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
    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 },
    });
    await act(async () => {
      view.dispatch({ selection: { anchor: 13 } });
    });

    await act(async () => {
      pastePng(view, "code.png");
    });
    const xhr = await waitForXhr(0);
    await act(async () => {
      xhr.respond(201, { data: { key: "assets/code-1.webp" } });
    });
    await act(() => wait(30));

    const rowBefore = jobRow(host, "code.png");
    expect(rowBefore.textContent).toContain("完了（保存済み・本文には未挿入）");
    expect(rowBefore.textContent).toContain("コードブロックの中のため");
    expect(rowBefore.textContent).toContain("画像自体は保存されています。");
    expect(view.state.doc.toString()).toBe(body);

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
    });
    await act(async () => {
      buttonInRow(jobRow(host, "code.png"), "本文に挿入").click();
    });
    await act(() => wait(30));

    expect(view.state.doc.toString()).toContain("![[code-1.webp]]");
    expect(jobRow(host, "code.png").textContent).toContain("完了（本文に挿入済み）");
    expect(
      [...jobRow(host, "code.png").querySelectorAll("button")].some(
        (button) => button.textContent === "本文に挿入",
      ),
    ).toBe(false);
  });

  it("keeps the article lock during upload when hidden and inserts once on return", async () => {
    const id = "blog/image-hidden-lock.md";
    const { view, host } = await mountWithFakeUpload(id);

    await act(async () => {
      pastePng(view, "hidden.png");
    });
    const xhr = await waitForXhr(0);

    await setVisibility("hidden");
    await expect(holdArticleLock(id)).rejects.toThrow("article lock already held");

    await act(async () => {
      xhr.respond(201, { data: { key: "assets/hidden-1.webp" } });
    });
    await waitFor(
      () => jobRow(host, "hidden.png").textContent?.includes("完了（本文に挿入済み）") ?? false,
      "upload inserted while hidden with lock held",
    );

    await setVisibility("visible");
    expect(view.state.doc.toString().match(/!\[\[hidden-1\.webp\]\]/g)).toHaveLength(1);
  });

  it("releases the article lock once an un-inserted upload finishes while hidden", async () => {
    const id = "blog/image-hidden-release.md";
    stubImagePlatform();
    await clearUnsyncedChange(id);
    const body = "# 見出し\n\n```\ncode\n```\n";
    const remote = makeDoc({ id, body });
    const { client } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });
    await act(async () => {
      view.dispatch({ selection: { anchor: 13 } });
      pastePng(view, "hidden-code.png");
    });
    const xhr = await waitForXhr(0);

    await setVisibility("hidden");
    await expect(holdArticleLock(id)).rejects.toThrow("article lock already held");

    await act(async () => {
      xhr.respond(201, { data: { key: "assets/hidden-code.webp" } });
    });
    await waitFor(
      () =>
        jobRow(host, "hidden-code.png").textContent?.includes("コードブロックの中のため") ?? false,
      "code block failure row",
    );

    let release: (() => void) | null = null;
    await waitFor(() => release !== null, "lock released after upload finishes while hidden", {
      tick: async () => {
        try {
          release = await holdArticleLock(id);
        } catch {
          await act(() => wait(10));
        }
      },
    });
    (release as (() => void) | null)?.();
  });

  it("accepts a paste during lock re-acquisition and inserts once editable", async () => {
    const id = "blog/image-reacquire-paste.md";
    stubImagePlatform();
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    // Release lock by going hidden while clean.
    await setVisibility("hidden");
    let otherRelease: (() => void) | null = null;
    await waitFor(() => otherRelease !== null, "lock released while hidden", {
      tick: async () => {
        try {
          otherRelease = await holdArticleLock(id);
        } catch {
          await act(() => wait(10));
        }
      },
    });

    // Return visible while another tab still holds the lock (re-acquisition pending).
    await setVisibility("visible");
    await act(async () => {
      view.dispatch({ selection: { anchor: 9 } });
      pastePng(view, "reacquire.png");
    });
    const xhr = await waitForXhr(0);
    await act(async () => {
      xhr.respond(201, { data: { key: "assets/reacquire-1.webp" } });
    });
    await waitFor(
      () => jobRow(host, "reacquire.png").textContent?.includes("完了（") ?? false,
      "upload done while still awaiting lock",
    );
    const rowWhileLocked = jobRow(host, "reacquire.png");
    expect(rowWhileLocked.textContent).toContain("いまこのタブでは編集できないため");
    expect(rowWhileLocked.textContent).not.toContain("コードブロックの中のため");
    expect(rowWhileLocked.textContent).not.toContain("本文に挿入済み");
    expect(
      [...rowWhileLocked.querySelectorAll("button")].some(
        (button) => button.textContent === "本文に挿入",
      ),
    ).toBe(true);
    expect(view.state.doc.toString()).not.toContain("reacquire-1.webp");

    // Releasing the other tab's lock lets this tab re-acquire and auto-insert once.
    await act(async () => {
      otherRelease?.();
    });
    await waitFor(
      () => view.state.doc.toString().includes("![[reacquire-1.webp]]"),
      "auto-inserted after lock re-acquired",
    );
    expect(view.state.doc.toString().match(/!\[\[reacquire-1\.webp\]\]/g)).toHaveLength(1);
    expect(jobRow(host, "reacquire.png").textContent).toContain("完了（本文に挿入済み）");
  });
});
