// Shared by the DOM tests of ArticleEditor; registers its own cleanup hook.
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
import { afterEach } from "vite-plus/test";
import { ArticleEditor } from "@/components/article-editor";
import { typeText } from "./type-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
});

export function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function makeDoc(overrides: Partial<ArticleDocument> = {}): ArticleDocument {
  return {
    id: "blog/autosync.md",
    type: "blog",
    slug: "autosync",
    title: "Autosync Title",
    tags: ["cms"],
    status: "draft",
    hasDraft: true,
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
  patchImpl: (body: Record<string, unknown>) => Promise<Response> | Response,
  postImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
  getItemImpl?: (id: string) => Promise<Response> | Response,
  discardImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
  /** Any other GET, such as the history endpoints; gets the whole URL for its query. */
  getImpl?: (url: URL) => Promise<Response> | Response,
  restoreImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
  duplicateImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
) {
  const patchCalls: Array<Record<string, unknown>> = [];
  const postCalls: Array<Record<string, unknown>> = [];
  const discardCalls: Array<Record<string, unknown>> = [];
  const restoreCalls: Array<Record<string, unknown>> = [];

  const client = createCmsRpcClient("http://cms.local", {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/articles/item" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchCalls.push(body);
        return patchImpl(body);
      }
      if (url.pathname === "/api/articles/item" && method === "GET" && getItemImpl) {
        return getItemImpl(url.searchParams.get("id") ?? "");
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
      if (method === "GET" && getImpl) {
        return getImpl(url);
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}`);
    },
  });

  return { client, patchCalls, postCalls, discardCalls, restoreCalls };
}

export async function mountEditor(
  props: Omit<Parameters<typeof ArticleEditor>[0], "editorHandleRef">,
) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const handleRef = { current: null as AtomicCodeMirrorEditorHandle | null };

  const render = async (nextProps = props) => {
    await act(async () => {
      root.render(
        createElement(ArticleEditor, {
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
    rerender: (nextProps: Omit<Parameters<typeof ArticleEditor>[0], "editorHandleRef">) =>
      render(nextProps),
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
