import type { AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import { createCmsRpcClient } from "@cms/api-contract/client";
import {
  type ArticleDocument,
  CMS_API_VERSION,
  createApiErrorBody,
} from "@cms/api-contract/schemas";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach } from "vite-plus/test";
import { ArticleEditor } from "@/components/article-editor";
import { tryArticleLock } from "@/lib/article-lock";
import { wait } from "./test-utils";
import { typeText } from "./type-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface FakeLockWaiter {
  callback: (lock: Lock | null) => unknown;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface FakeLockState {
  held: boolean;
  queue: FakeLockWaiter[];
}

export function createFakeLockManager(): { locks: LockManager; reset: () => void } {
  const states = new Map<string, FakeLockState>();

  const getState = (name: string): FakeLockState => {
    let state = states.get(name);
    if (!state) {
      state = { held: false, queue: [] };
      states.set(name, state);
    }
    return state;
  };

  const pump = (name: string) => {
    const state = states.get(name);
    if (!state || state.held) {
      return;
    }
    const next = state.queue.shift();
    if (!next) {
      return;
    }
    if (next.signal && next.onAbort) {
      next.signal.removeEventListener("abort", next.onAbort);
    }
    state.held = true;
    const lock = { name, mode: "exclusive" } as Lock;
    Promise.resolve()
      .then(() => next.callback(lock))
      .then(
        (result) => {
          state.held = false;
          next.resolve(result);
          pump(name);
        },
        (error) => {
          state.held = false;
          next.reject(error);
          pump(name);
        },
      );
  };

  const makeAbortError = () => new DOMException("The request was aborted.", "AbortError");

  const locks = {
    request(
      name: string,
      optionsOrCallback: LockOptions | ((lock: Lock | null) => unknown),
      maybeCallback?: (lock: Lock | null) => unknown,
    ): Promise<unknown> {
      const options: LockOptions = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
      const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;

      if (options.signal?.aborted) {
        return Promise.reject(makeAbortError());
      }

      const state = getState(name);
      if (options.ifAvailable) {
        if (state.held) {
          return Promise.resolve().then(() => callback(null));
        }
        state.held = true;
        const lock = { name, mode: "exclusive" } as Lock;
        return Promise.resolve()
          .then(() => callback(lock))
          .then(
            (result) => {
              state.held = false;
              pump(name);
              return result;
            },
            (error) => {
              state.held = false;
              pump(name);
              throw error;
            },
          );
      }

      return new Promise((resolve, reject) => {
        const waiter: FakeLockWaiter = {
          callback,
          resolve,
          reject,
          signal: options.signal,
        };
        if (options.signal) {
          const onAbort = () => {
            const index = state.queue.indexOf(waiter);
            if (index !== -1) {
              state.queue.splice(index, 1);
              reject(makeAbortError());
            }
          };
          waiter.onAbort = onAbort;
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
        state.queue.push(waiter);
        pump(name);
      });
    },
    query: async () => ({ held: [], pending: [] }),
  } as unknown as LockManager;

  return {
    locks,
    reset: () => {
      for (const state of states.values()) {
        for (const waiter of state.queue.splice(0)) {
          if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener("abort", waiter.onAbort);
          }
          waiter.reject(makeAbortError());
        }
        state.held = false;
      }
      states.clear();
    },
  };
}

let originalLocksDescriptor: PropertyDescriptor | undefined;
let activeFakeLocks: ReturnType<typeof createFakeLockManager> | null = null;

beforeEach(() => {
  originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, "locks");
  activeFakeLocks = createFakeLockManager();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: activeFakeLocks.locks,
  });
});

export async function holdArticleLock(articleId: string): Promise<() => void> {
  const release = await tryArticleLock(articleId);
  if (!release) {
    throw new Error(`article lock already held: ${articleId}`);
  }
  return release;
}

export const FAST_TIMINGS = {
  localSaveDelayMs: 25,
  localSaveMaxWaitMs: 80,
  remoteSaveDelayMs: 70,
  remoteSaveMaxWaitMs: 180,
  backoffInitialMs: 40,
  backoffMaxMs: 160,
} as const;

export const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
  activeFakeLocks?.reset();
  activeFakeLocks = null;
  if (originalLocksDescriptor) {
    Object.defineProperty(navigator, "locks", originalLocksDescriptor);
  } else {
    delete (navigator as { locks?: LockManager }).locks;
  }
});

export function makeDoc(overrides: Partial<ArticleDocument> = {}): ArticleDocument {
  return {
    id: "blog/autosync.md",
    type: "blog",
    slug: "autosync",
    title: "Autosync Title",
    tags: ["cms"],
    status: "draft",
    hasDraft: true,
    onMain: false,
    revision: "rev-1",
    updatedAt: "2026-12-06T00:00:00.000Z",
    updatedBy: "web",
    body: "# 見出し\n\n本文\n",
    frontmatterRaw: "title: Autosync Title\nslug: autosync\n",
    ref: "draft",
    ...overrides,
  };
}

export function createFakeClient(
  patchImpl: (body: Record<string, unknown>, init?: RequestInit) => Promise<Response> | Response,
  postImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
  getItemImpl?: (id: string, init?: RequestInit) => Promise<Response> | Response,
  discardImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
  getImpl?: (url: URL) => Promise<Response> | Response,
  restoreImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
  duplicateImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
  publishImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
  unpublishImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
  deleteArticleImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
  publicationCheckImpl?: (id: string) => Promise<Response> | Response,
  backlinksImpl?: (id: string) => Promise<Response> | Response,
  deployStatusImpl?: (commitSha: string) => Promise<Response> | Response,
) {
  const patchCalls: Array<Record<string, unknown>> = [];
  const postCalls: Array<Record<string, unknown>> = [];
  const discardCalls: Array<Record<string, unknown>> = [];
  const restoreCalls: Array<Record<string, unknown>> = [];
  const publishCalls: Array<Record<string, unknown>> = [];
  const unpublishCalls: Array<Record<string, unknown>> = [];
  const deleteCalls: Array<Record<string, unknown>> = [];
  const publicationCheckCalls: string[] = [];
  const backlinksCalls: string[] = [];
  const deployStatusCalls: string[] = [];

  const client = createCmsRpcClient("http://cms.local", {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/articles/item" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchCalls.push(body);
        return patchImpl(body, init);
      }
      if (url.pathname === "/api/articles/item" && method === "GET" && getItemImpl) {
        return getItemImpl(url.searchParams.get("id") ?? "", init);
      }
      if (url.pathname === "/api/articles" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postCalls.push(body);
        if (postImpl) {
          return postImpl(body);
        }
      }
      if (url.pathname === "/api/articles/discard" && method === "POST" && discardImpl) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        discardCalls.push(body);
        return discardImpl(body);
      }
      if (url.pathname === "/api/articles/restore" && method === "POST" && restoreImpl) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        restoreCalls.push(body);
        return restoreImpl(body);
      }
      if (url.pathname === "/api/articles/duplicate" && method === "POST" && duplicateImpl) {
        return duplicateImpl(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      }
      if (url.pathname === "/api/articles/publish" && method === "POST" && publishImpl) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        publishCalls.push(body);
        return publishImpl(body);
      }
      if (url.pathname === "/api/articles/unpublish" && method === "POST" && unpublishImpl) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        unpublishCalls.push(body);
        return unpublishImpl(body);
      }
      if (url.pathname === "/api/articles/delete" && method === "POST" && deleteArticleImpl) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        deleteCalls.push(body);
        return deleteArticleImpl(body);
      }
      if (
        url.pathname === "/api/articles/publication-check" &&
        method === "GET" &&
        publicationCheckImpl
      ) {
        const id = url.searchParams.get("id") ?? "";
        publicationCheckCalls.push(id);
        return publicationCheckImpl(id);
      }
      if (url.pathname === "/api/articles/backlinks" && method === "GET" && backlinksImpl) {
        const id = url.searchParams.get("id") ?? "";
        backlinksCalls.push(id);
        return backlinksImpl(id);
      }
      if (url.pathname === "/api/articles/deploy-status" && method === "GET" && deployStatusImpl) {
        const commitSha = url.searchParams.get("commitSha") ?? "";
        deployStatusCalls.push(commitSha);
        return deployStatusImpl(commitSha);
      }
      if (method === "GET" && getImpl) {
        return getImpl(url);
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}`);
    },
  });

  return {
    client,
    patchCalls,
    postCalls,
    discardCalls,
    restoreCalls,
    publishCalls,
    unpublishCalls,
    deleteCalls,
    publicationCheckCalls,
    backlinksCalls,
    deployStatusCalls,
  };
}

export type EditorProps = Parameters<typeof ArticleEditor>[0];
type MountEditorProps = Omit<EditorProps, "editorHandleRef" | "statusSlot" | "menuSlot"> &
  Partial<Pick<EditorProps, "statusSlot" | "menuSlot">>;

export function createEditorHost() {
  const host = document.createElement("div");
  const statusSlot = document.createElement("div");
  const menuSlot = document.createElement("div");
  const container = document.createElement("div");
  host.append(statusSlot, menuSlot, container);
  document.body.append(host);

  return { host, container, slots: { statusSlot, menuSlot } };
}

export function statusSaveButton(scope: HTMLElement): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    button.getAttribute("aria-label")?.startsWith("今すぐ保存"),
  );
}

export async function mountEditor(props: MountEditorProps) {
  const { host, container, slots } = createEditorHost();
  const root = createRoot(container);
  const handleRef = { current: null as AtomicCodeMirrorEditorHandle | null };

  const render = async (nextProps = props) => {
    await act(async () => {
      root.render(
        createElement(ArticleEditor, {
          ...slots,
          ...nextProps,
          editorHandleRef: handleRef,
        }),
      );
    });
  };

  await render(props);

  for (let i = 0; i < 60 && !handleRef.current; i += 1) {
    await act(() => wait(10));
  }

  const handle = handleRef.current;
  const contentDom = handle?.getContentDOM();
  const view = contentDom ? EditorView.findFromDOM(contentDom) : null;
  if (!handle || !view) {
    throw new Error("editor did not mount");
  }

  const close = async () => {
    await act(async () => root.unmount());
    host.remove();
    await wait(20);
  };
  cleanups.push(close);

  return {
    handle,
    view,
    host,
    rerender: (nextProps: MountEditorProps) => render(nextProps),
    close,
  };
}

export async function typeAtEnd(view: EditorView, text: string) {
  await act(async () => {
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    typeText(view, text);
  });
}

export function alertText(host: HTMLElement) {
  return [...host.querySelectorAll('[role="alert"]')].map((node) => node.textContent).join("\n");
}

export function jsonOk<T>(data: T, status = 200) {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "content-type": "application/json", "x-cms-api-version": CMS_API_VERSION },
  });
}

export function jsonErr(
  status: number,
  code: Parameters<typeof createApiErrorBody>[0],
  message: string,
  details?: Record<string, unknown>,
) {
  return new Response(JSON.stringify(createApiErrorBody(code, message, undefined, details)), {
    status,
    headers: { "content-type": "application/json", "x-cms-api-version": CMS_API_VERSION },
  });
}
