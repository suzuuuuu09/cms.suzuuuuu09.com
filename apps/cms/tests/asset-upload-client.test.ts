import { CMS_API_VERSION, CMS_CLIENT_API_VERSION_HEADER } from "@cms/api-contract/schemas";
import { describe, expect, it } from "vite-plus/test";
import {
  AssetUploader,
  type AssetUploadProgressEventLike,
  AssetUploadError,
  type AssetUploadXhr,
} from "@/lib/asset-upload-client";

class FakeXhr implements AssetUploadXhr {
  upload: { onprogress: ((event: AssetUploadProgressEventLike) => void) | null } = {
    onprogress: null,
  };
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
  aborted = false;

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
    this.aborted = true;
    this.onabort?.();
  }

  emitProgress(loaded: number, total: number, lengthComputable = true): void {
    this.upload.onprogress?.({ loaded, total, lengthComputable });
  }
  respond(status: number, body: unknown): void {
    this.status = status;
    this.responseText = typeof body === "string" ? body : JSON.stringify(body);
    this.onload?.();
  }
  failNetwork(): void {
    this.onerror?.();
  }
}

function setup() {
  const xhrs: FakeXhr[] = [];
  let keyCounter = 0;
  const uploader = new AssetUploader({
    baseUrl: "http://cms.local/",
    createXhr: () => {
      const xhr = new FakeXhr();
      xhrs.push(xhr);
      return xhr;
    },
    createIdempotencyKey: () => `key-${(keyCounter += 1)}`,
  });
  return { uploader, xhrs };
}

const webpBlob = () => new Blob(["RIFF....WEBP"], { type: "image/webp" });

function errorBody(code: string, reason?: string) {
  return {
    error: {
      code,
      message: "server message",
      ...(reason === undefined ? {} : { details: { reason } }),
    },
  };
}

describe("AssetUploader", () => {
  it("posts the WebP bytes with the content type, idempotency key, and API version headers", async () => {
    const { uploader, xhrs } = setup();
    const blob = webpBlob();
    const prepared = uploader.prepare(blob, "blog/my article.md");

    const { promise } = prepared.send();
    const xhr = xhrs[0] as FakeXhr;

    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("http://cms.local/api/assets?articleId=blog%2Fmy%20article.md");
    expect(xhr.headers.get("Content-Type")).toBe("image/webp");
    expect(xhr.headers.get("Idempotency-Key")).toBe("key-1");
    expect(xhr.headers.get(CMS_CLIENT_API_VERSION_HEADER)).toBe(CMS_API_VERSION);
    expect(xhr.sentBody).toBe(blob);
    expect(xhr.withCredentials).toBe(true);

    xhr.respond(201, { data: { key: "assets/my-article-1.webp" } });
    await expect(promise).resolves.toEqual({ key: "assets/my-article-1.webp" });
  });

  it("reports upload progress as a percentage, and null when unmeasurable", async () => {
    const { uploader, xhrs } = setup();
    const progress: Array<number | null> = [];
    const { promise } = uploader.prepare(webpBlob(), "blog/a.md").send({
      onProgress: (event) => progress.push(event.percent),
    });
    const xhr = xhrs[0] as FakeXhr;

    xhr.emitProgress(25, 100);
    xhr.emitProgress(100, 100);
    xhr.emitProgress(10, 0, false);
    xhr.respond(200, { data: { key: "assets/a-1.webp" } });

    await expect(promise).resolves.toEqual({ key: "assets/a-1.webp" });
    expect(progress).toEqual([25, 100, null]);
  });

  it("aborts the request and settles as cancelled", async () => {
    const { uploader, xhrs } = setup();
    const handle = uploader.prepare(webpBlob(), "blog/a.md").send();
    const assertion = expect(handle.promise).rejects.toMatchObject({
      name: "AssetUploadError",
      kind: "aborted",
    });

    handle.abort();

    expect((xhrs[0] as FakeXhr).aborted).toBe(true);
    await assertion;
  });

  it("reuses the same idempotency key and bytes on a manual retry", async () => {
    const { uploader, xhrs } = setup();
    const blob = webpBlob();
    const prepared = uploader.prepare(blob, "blog/a.md");

    const first = prepared.send();
    const firstRejection = expect(first.promise).rejects.toBeInstanceOf(AssetUploadError);
    (xhrs[0] as FakeXhr).respond(503, errorBody("ASSET_STORAGE_UNAVAILABLE", "storage-limit"));
    await firstRejection;

    const second = prepared.send();
    const retryXhr = xhrs[1] as FakeXhr;
    expect(retryXhr.headers.get("Idempotency-Key")).toBe("key-1");
    expect(retryXhr.sentBody).toBe(blob);
    retryXhr.respond(201, { data: { key: "assets/a-2.webp" } });
    await expect(second.promise).resolves.toEqual({ key: "assets/a-2.webp" });
  });

  it("gives each prepared operation its own idempotency key", () => {
    const { uploader, xhrs } = setup();
    uploader.prepare(webpBlob(), "blog/a.md").send();
    uploader.prepare(webpBlob(), "blog/a.md").send();

    expect((xhrs[0] as FakeXhr).headers.get("Idempotency-Key")).toBe("key-1");
    expect((xhrs[1] as FakeXhr).headers.get("Idempotency-Key")).toBe("key-2");
  });

  it("reports a network failure in Japanese", async () => {
    const { uploader, xhrs } = setup();
    const { promise } = uploader.prepare(webpBlob(), "blog/a.md").send();
    const assertion = expect(promise).rejects.toMatchObject({
      kind: "network",
      message: expect.stringContaining("ネットワークに接続できなかった"),
    });

    (xhrs[0] as FakeXhr).failNetwork();
    await assertion;
  });

  it("marks a 409 conflict as not retryable and tells the user to pick the file again", async () => {
    const { uploader, xhrs } = setup();
    const { promise } = uploader.prepare(webpBlob(), "blog/a.md").send();
    const assertion = expect(promise).rejects.toMatchObject({
      kind: "http",
      status: 409,
      code: "ASSET_CONFLICT",
      canRetry: false,
      message: expect.stringContaining("このまま再試行しても完了しません"),
    });
    const messageCheck = (async () => {
      await assertion;
    })();

    (xhrs[0] as FakeXhr).respond(409, errorBody("ASSET_CONFLICT"));
    await messageCheck;

    const { uploader: secondUploader, xhrs: secondXhrs } = setup();
    const retryable = secondUploader.prepare(webpBlob(), "blog/a.md").send();
    const retryableAssertion = expect(retryable.promise).rejects.toMatchObject({
      canRetry: true,
    });
    (secondXhrs[0] as FakeXhr).respond(
      503,
      errorBody("ASSET_STORAGE_UNAVAILABLE", "storage-limit"),
    );
    await retryableAssertion;
  });

  it("rejects a success response without a key instead of inventing one", async () => {
    const { uploader, xhrs } = setup();
    const { promise } = uploader.prepare(webpBlob(), "blog/a.md").send();
    const assertion = expect(promise).rejects.toMatchObject({ kind: "invalid-response" });

    (xhrs[0] as FakeXhr).respond(200, { data: {} });
    await assertion;
  });
});

describe("server error reasons in Japanese (ADR-070)", () => {
  const cases: Array<{
    status: number;
    code: string;
    reason?: string;
    message: string;
  }> = [
    { status: 413, code: "PAYLOAD_TOO_LARGE", message: "画像が大きすぎます" },
    { status: 415, code: "UNSUPPORTED_MEDIA_TYPE", message: "WebP 形式の画像でない" },
    {
      status: 422,
      code: "INVALID_FRONTMATTER",
      message: "slug が設定されていないためアップロードできません",
    },
    { status: 409, code: "ASSET_CONFLICT", message: "競合しました" },
    {
      status: 503,
      code: "ASSET_STORAGE_UNAVAILABLE",
      reason: "storage-limit",
      message: "無料枠の上限に近づいている",
    },
    {
      status: 503,
      code: "ASSET_STORAGE_UNAVAILABLE",
      reason: "class-a-limit",
      message: "書き込み回数の無料枠の上限に近づいている",
    },
    {
      status: 503,
      code: "ASSET_STORAGE_UNAVAILABLE",
      reason: "usage-unavailable",
      message: "使用量を確認できない",
    },
    {
      status: 503,
      code: "ASSET_STORAGE_UNAVAILABLE",
      message: "保存先がまだ設定されていません",
    },
    { status: 401, code: "UNAUTHORIZED", message: "認証が切れている" },
  ];

  for (const { status, code, reason, message } of cases) {
    it(`maps ${status} ${code}${reason ? ` (${reason})` : ""} to ${message}`, async () => {
      const { uploader, xhrs } = setup();
      const { promise } = uploader.prepare(webpBlob(), "blog/a.md").send();
      const assertion = expect(promise).rejects.toMatchObject({
        kind: "http",
        status,
        code,
        ...(reason === undefined ? {} : { reason }),
        message: expect.stringContaining(message),
      });

      (xhrs[0] as FakeXhr).respond(status, errorBody(code, reason));
      await assertion;
    });
  }
});
