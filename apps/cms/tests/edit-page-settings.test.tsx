// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { createCmsRpcClient, type CmsRpcClient } from "@cms/api-contract/client";
import {
  type CmsSettings,
  CMS_API_VERSION,
  DEFAULT_CMS_SETTINGS,
  type SettingsDocument,
} from "@cms/api-contract/schemas";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import EditPage from "@/pages/edit";
import { cleanups, jsonOk, makeDoc, wait } from "./editor-harness";

const ARTICLE_ID = "blog/edit-page-settings.md";

// The upload transport, replaced with a recording fake (ADR-070).
class FakeXhr {
  static instances: FakeXhr[] = [];
  upload: { onprogress: ((event: { loaded: number; total: number }) => void) | null } = {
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

interface ConversionRecords {
  qualities: number[];
  canvases: Array<{ width: number; height: number }>;
}

/** Records what conversion asks the canvas for, so tests can see the settings it used. */
function stubImagePlatform(bitmap: { width: number; height: number }): ConversionRecords {
  const records: ConversionRecords = { qualities: [], canvases: [] };
  vi.stubGlobal("createImageBitmap", async () => ({
    width: bitmap.width,
    height: bitmap.height,
    close() {},
  }));
  vi.stubGlobal(
    "OffscreenCanvas",
    class RecordingCanvas {
      constructor(
        public width: number,
        public height: number,
      ) {
        records.canvases.push({ width, height });
      }
      getContext() {
        return { drawImage() {} };
      }
      convertToBlob(options: { type: string; quality: number }) {
        records.qualities.push(options.quality);
        return Promise.resolve(new Blob(["converted-webp"], { type: "image/webp" }));
      }
    },
  );
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  return records;
}

afterEach(async () => {
  await wait(0);
  vi.unstubAllGlobals();
  FakeXhr.instances = [];
});

function settingsDocument(
  revision: string,
  image: Partial<CmsSettings["image"]>,
): SettingsDocument {
  const settings = JSON.parse(JSON.stringify(DEFAULT_CMS_SETTINGS)) as CmsSettings;
  return { revision, settings: { ...settings, image: { ...settings.image, ...image } } };
}

interface SettingsHandlers {
  get: (call: number) => Promise<Response> | Response;
  put: (body: Record<string, unknown>) => Promise<Response> | Response;
}

function jsonOkWithMeta<T>(data: T) {
  return new Response(JSON.stringify({ data, meta: { total: 1, nextCursor: null } }), {
    status: 200,
    headers: { "content-type": "application/json", "x-cms-api-version": CMS_API_VERSION },
  });
}

/** An EditPage client: the article endpoints plus the test's settings handlers. */
function createEditPageClient(handlers: SettingsHandlers): CmsRpcClient {
  const doc = makeDoc({ id: ARTICLE_ID });
  const { body: _body, frontmatterRaw: _frontmatterRaw, ref: _ref, ...summary } = doc;
  let settingsGetCalls = 0;
  return createCmsRpcClient("http://cms.local", {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/articles" && method === "GET") {
        return jsonOkWithMeta([summary]);
      }
      if (url.pathname === "/api/articles/sync-state" && method === "GET") {
        return jsonOk({ mainVersion: "main-v1", drafts: { [ARTICLE_ID]: doc.revision } });
      }
      if (url.pathname === "/api/articles/item" && method === "GET") {
        return jsonOk(doc);
      }
      if (url.pathname === "/api/articles/backlinks" && method === "GET") {
        return jsonOk([]);
      }
      if (url.pathname === "/api/articles/item" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonOk({
          ...doc,
          body: String(body.body ?? doc.body),
          frontmatterRaw: String(body.frontmatterRaw ?? doc.frontmatterRaw),
          revision: "rev-2",
        });
      }
      if (url.pathname === "/api/settings" && method === "GET") {
        settingsGetCalls += 1;
        return handlers.get(settingsGetCalls);
      }
      if (url.pathname === "/api/settings" && method === "PUT") {
        return handlers.put(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}`);
    },
  });
}

async function mountEditPage(client: CmsRpcClient) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(EditPage, {
        client,
        initialArticleId: ARTICLE_ID,
        pollIntervalMs: 60_000,
        syncTimings: {
          localSaveDelayMs: 20,
          localSaveMaxWaitMs: 60,
          remoteSaveDelayMs: 5_000,
          remoteSaveMaxWaitMs: 5_000,
          backoffInitialMs: 40,
          backoffMaxMs: 160,
        },
      }),
    );
  });
  for (let attempt = 0; attempt < 60 && !host.querySelector(".cm-content"); attempt += 1) {
    await act(() => wait(10));
  }
  if (!host.querySelector(".cm-content")) {
    throw new Error("editor did not mount");
  }
  cleanups.push(async () => {
    await act(async () => root.unmount());
    host.remove();
    await wait(20);
  });
  return { host };
}

async function waitFor(check: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) {
      return;
    }
    await act(() => wait(10));
  }
  throw new Error(`${description} never happened`);
}

function dialogOf(host: HTMLElement): HTMLDialogElement {
  // The page renders other dialogs (the navigation pane); the settings one
  // is the open dialog, or the one holding the image settings fields.
  const dialogs = [...host.querySelectorAll<HTMLDialogElement>("dialog")];
  const dialog =
    dialogs.find((candidate) => candidate.open) ??
    dialogs.find((candidate) => candidate.textContent?.includes("画質")) ??
    dialogs[0];
  if (!dialog) {
    throw new Error("dialog not found");
  }
  return dialog;
}

function buttonByText(scope: HTMLElement, label: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === label,
  );
  if (!found) {
    throw new Error(`no button "${label}"`);
  }
  return found;
}

function fieldByLabel(scope: HTMLElement, labelPart: string): HTMLInputElement {
  const label = [...scope.querySelectorAll("label")].find((item) =>
    item.textContent?.includes(labelPart),
  );
  const control = label?.control as HTMLInputElement | undefined;
  if (!control) {
    throw new Error(`no field "${labelPart}"`);
  }
  return control;
}

async function fillField(host: HTMLElement, labelPart: string, value: string) {
  const input = fieldByLabel(dialogOf(host), labelPart);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pastePng(host: HTMLElement, name: string) {
  const contentDom = host.querySelector<HTMLElement>(".cm-content");
  const view = contentDom ? EditorView.findFromDOM(contentDom) : null;
  if (!view) {
    throw new Error("editor view not found");
  }
  await act(async () => {
    view.dispatch({ selection: { anchor: 9 } });
  });
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { files: [new File(["png-bytes"], name, { type: "image/png" })] },
  });
  await act(async () => {
    view.contentDOM.dispatchEvent(event);
  });
}

describe("synced settings in the edit page (ADR-073 PR 2)", () => {
  it("converts a pasted image with the image settings from the initial GET", async () => {
    const records = stubImagePlatform({ width: 1000, height: 500 });
    await clearUnsyncedChange(ARTICLE_ID);
    const document = settingsDocument("rev-1", { quality: 40, maxLongEdgePx: 600 });
    let settingsGetCalls = 0;
    const client = createEditPageClient({
      get: () => {
        settingsGetCalls += 1;
        return jsonOk(document);
      },
      put: () => expect.unreachable("the dialog is not used in this test"),
    });
    const { host } = await mountEditPage(client);
    await waitFor(() => settingsGetCalls >= 1, "initial settings GET");
    await act(() => wait(30));

    await pastePng(host, "photo.png");
    await waitFor(() => FakeXhr.instances.length >= 1, "converted upload to start");

    expect(records.qualities).toEqual([0.4]);
    expect(records.canvases).toEqual([{ width: 600, height: 300 }]);
  });

  it("keeps settings saved in the dialog when the slow initial GET resolves afterwards", async () => {
    const records = stubImagePlatform({ width: 100, height: 100 });
    await clearUnsyncedChange(ARTICLE_ID);

    let resolveInitial!: (response: Response) => void;
    const initialPending = new Promise<Response>((resolve) => {
      resolveInitial = resolve;
    });
    const dialogDocument = settingsDocument("rev-1", { quality: 80 });
    const savedDocument = settingsDocument("rev-2", { quality: 95 });
    const staleDocument = settingsDocument("rev-1", { quality: 75 });
    const putBodies: Array<Record<string, unknown>> = [];
    const client = createEditPageClient({
      // The first GET (the page's initial read) stays pending until the test
      // resolves it; the dialog's own GET answers at once.
      get: (call) => (call === 1 ? initialPending : jsonOk(dialogDocument)),
      put: (body) => {
        putBodies.push(body);
        return jsonOk(savedDocument);
      },
    });
    const { host } = await mountEditPage(client);

    const gear = host.querySelector<HTMLButtonElement>('button[aria-label="設定"]');
    if (!gear) {
      throw new Error("settings button not found");
    }
    await act(async () => {
      gear.click();
    });
    await waitFor(
      () =>
        fieldByLabel(dialogOf(host), "画質").value === "80" &&
        !fieldByLabel(dialogOf(host), "画質").disabled,
      "dialog loaded its settings",
    );

    await fillField(host, "画質", "95");
    await act(async () => {
      buttonByText(dialogOf(host), "保存").click();
      await wait(30);
    });
    await waitFor(
      () => dialogOf(host).textContent?.includes("保存しました。") ?? false,
      "dialog save",
    );
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0]?.revision).toBe("rev-1");

    await act(async () => {
      buttonByText(dialogOf(host), "閉じる").click();
    });

    // The page's first read finally answers, with the older settings it fetched.
    await act(async () => {
      resolveInitial(jsonOk(staleDocument));
      await wait(50);
    });

    await pastePng(host, "photo.png");
    await waitFor(() => FakeXhr.instances.length >= 1, "converted upload to start");

    // Conversion still uses the saved quality, not the stale initial read.
    expect(records.qualities).toEqual([0.95]);
  });
});
