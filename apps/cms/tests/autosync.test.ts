// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import type { AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import { createCmsRpcClient } from "@cms/api-contract/client";
import {
  type ArticleDocument,
  CMS_API_VERSION,
  createApiErrorBody,
} from "@cms/api-contract/schemas";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ArticleEditor } from "@/components/article-editor";
import { classifySyncError } from "@/lib/sync-polling";
import { clearUnsyncedChange, loadUnsyncedChange, recordEdit } from "@/lib/unsynced-changes";
import { typeText } from "./type-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FAST_TIMINGS = {
  localSaveDelayMs: 25,
  localSaveMaxWaitMs: 80,
  remoteSaveDelayMs: 70,
  remoteSaveMaxWaitMs: 180,
  backoffInitialMs: 40,
  backoffMaxMs: 160,
} as const;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeDoc(overrides: Partial<ArticleDocument> = {}): ArticleDocument {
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

function createFakeClient(
  patchImpl: (body: Record<string, unknown>) => Promise<Response> | Response,
  postImpl?: (body: Record<string, unknown>) => Promise<Response> | Response,
) {
  const patchCalls: Array<Record<string, unknown>> = [];
  const postCalls: Array<Record<string, unknown>> = [];

  const client = createCmsRpcClient("http://cms.local", {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/articles/item" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchCalls.push(body);
        return patchImpl(body);
      }
      if (url.pathname === "/api/articles" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postCalls.push(body);
        if (postImpl) {
          return postImpl(body);
        }
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}`);
    },
  });

  return { client, patchCalls, postCalls };
}

async function mountEditor(props: Omit<Parameters<typeof ArticleEditor>[0], "editorHandleRef">) {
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

async function typeAtEnd(view: EditorView, text: string) {
  await act(async () => {
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    typeText(view, text);
  });
}

function alertText(host: HTMLElement) {
  return [...host.querySelectorAll('[role="alert"]')].map((node) => node.textContent).join("\n");
}

function jsonOk<T>(data: T, status = 200) {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "content-type": "application/json", "x-cms-api-version": CMS_API_VERSION },
  });
}

function jsonErr(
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

describe("ArticleEditor autosync and protections", () => {
  it("flushes to IndexedDB within localSaveMaxWaitMs even during continuous typing", async () => {
    const id = "blog/maxwait-local.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );

    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: {
        ...FAST_TIMINGS,
        localSaveDelayMs: 60,
        localSaveMaxWaitMs: 55,
        remoteSaveDelayMs: 5_000,
      },
    });

    await typeAtEnd(view, "1");
    await act(() => wait(30));
    await typeAtEnd(view, "2");
    await act(() => wait(40));

    const saved = await loadUnsyncedChange(id);
    expect(saved?.body).toBe(`${remote.body}12`);
    expect(saved?.baseBody).toBe(remote.body);
    expect(saved?.baseFrontmatterRaw).toBe(remote.frontmatterRaw);
  });

  it("auto-saves to GitHub after delay, clears IndexedDB, and notifies onRemoteSynced", async () => {
    const id = "blog/auto-remote.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const onRemoteSynced = vi.fn();
    const { client, patchCalls } = createFakeClient(async (input) =>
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
      syncTimings: FAST_TIMINGS,
      onRemoteSynced,
    });

    await typeAtEnd(view, "追記");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 50));

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]).toMatchObject({
      id,
      revision: "rev-1",
      body: `${remote.body}追記`,
      frontmatterRaw: remote.frontmatterRaw,
    });
    expect(await loadUnsyncedChange(id)).toBeUndefined();
    expect(host.textContent).toContain("リモートと一致");
    expect(onRemoteSynced).toHaveBeenCalledWith(expect.objectContaining({ revision: "rev-2" }));
  });

  it("keeps saving serial when new edits arrive mid-flight and sends the follow-up edit afterwards", async () => {
    const id = "blog/serial-save.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });

    let resolveFirst!: (res: Response) => void;
    let callNum = 0;
    const { client, patchCalls } = createFakeClient((input) => {
      callNum += 1;
      if (callNum === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" }));
    });

    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await typeAtEnd(view, "A");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
    expect(patchCalls).toHaveLength(1);

    // Edit while the first PATCH is still in flight; must not start a second concurrent PATCH.
    await typeAtEnd(view, "B");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
    expect(patchCalls).toHaveLength(1);

    await act(async () => {
      resolveFirst(jsonOk(makeDoc({ id, body: `${remote.body}A`, revision: "rev-2" })));
      await wait(10);
    });
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 60));

    expect(patchCalls).toHaveLength(2);
    expect(patchCalls[1]).toMatchObject({
      id,
      revision: "rev-2",
      body: `${remote.body}AB`,
    });
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("saves immediately on manual button or Cmd/Ctrl+S and skips request when already synced", async () => {
    const id = "blog/manual-save.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );

    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 10_000 },
    });

    const saveBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("保存"),
    );
    expect(saveBtn).toBeDefined();

    // No local diff -> manual save does not hit API.
    await act(async () => {
      saveBtn?.click();
      await wait(20);
    });
    expect(patchCalls).toHaveLength(0);

    await typeAtEnd(view, "手動");
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }),
      );
      await wait(30);
    });
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.body).toBe(`${remote.body}手動`);
  });

  it("pauses remote auto-save while frontmatter is invalid and resumes once fixed", async () => {
    const id = "blog/invalid-fm.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );

    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    const yamlTab = [...host.querySelectorAll("button")].find((b) => b.textContent === "YAML");
    await act(async () => {
      yamlTab?.click();
    });

    const textarea = host.querySelector(
      'textarea[aria-label="Frontmatter（YAML）"]',
    ) as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "category: invalid-category\n");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 60));

    expect(patchCalls).toHaveLength(0);
    expect(alertText(host)).toContain("自動保存を一時停止");
    expect((await loadUnsyncedChange(id))?.frontmatterRaw).toBe("category: invalid-category\n");

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "title: Fixed\nslug: invalid-fm\ncategory: tech\n");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 60));

    expect(patchCalls).toHaveLength(1);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("stops auto-save and keeps IndexedDB on 409 conflict and 401 auth expiration", async () => {
    const conflictId = "blog/conflict-409.md";
    await clearUnsyncedChange(conflictId);
    const conflictRemote = makeDoc({ id: conflictId });
    const { client: conflictClient, patchCalls: conflictCalls } = createFakeClient(() =>
      jsonErr(409, "REVISION_CONFLICT", "Conflict"),
    );

    const first = await mountEditor({
      articleId: conflictId,
      articleType: "blog",
      remote: conflictRemote,
      client: conflictClient,
      syncTimings: FAST_TIMINGS,
    });
    await typeAtEnd(first.view, "競合");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 80));

    expect(conflictCalls).toHaveLength(1);
    expect(alertText(first.host)).toContain("リモートが更新されています");
    expect((await loadUnsyncedChange(conflictId))?.body).toBe(`${conflictRemote.body}競合`);
    await first.close();

    const authId = "blog/auth-401.md";
    await clearUnsyncedChange(authId);
    const authRemote = makeDoc({ id: authId });
    const onAuthExpired = vi.fn();
    const { client: authClient, patchCalls: authCalls } = createFakeClient(() =>
      jsonErr(401, "UNAUTHORIZED", "Expired"),
    );

    const second = await mountEditor({
      articleId: authId,
      articleType: "blog",
      remote: authRemote,
      client: authClient,
      syncTimings: FAST_TIMINGS,
      onAuthExpired,
    });
    await typeAtEnd(second.view, "未送信");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 80));

    expect(authCalls).toHaveLength(1);
    expect(onAuthExpired).toHaveBeenCalledTimes(1);
    expect(alertText(second.host)).toContain("ログイン");
    expect((await loadUnsyncedChange(authId))?.body).toBe(`${authRemote.body}未送信`);
  });

  it("retries 503 with backoff and retries immediately when coming back online", async () => {
    const id = "blog/retry-503.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    let attempt = 0;
    const { client, patchCalls } = createFakeClient(async (input) => {
      attempt += 1;
      if (attempt === 1) {
        return jsonErr(503, "UPSTREAM_UNAVAILABLE", "GitHub down", { retryAfterSeconds: 60 });
      }
      return jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" }));
    });

    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await typeAtEnd(view, "障害中");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));

    expect(patchCalls).toHaveLength(1);
    expect(alertText(host)).toContain("再試行");

    // Online event cancels the 60s retry-after wait and retries immediately.
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await wait(40);
    });
    expect(patchCalls).toHaveLength(2);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("offers recreate and discard on 404 when unsynced changes exist", async () => {
    const id = "blog/missing-404.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}残したい文`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );

    const onArticleRecreated = vi.fn();
    const { client, postCalls, patchCalls } = createFakeClient(
      async (input) =>
        jsonOk(
          makeDoc({
            id,
            body: String(input.body),
            frontmatterRaw: String(input.frontmatterRaw),
            revision: "rev-new-2",
          }),
        ),
      async () => jsonOk(makeDoc({ id, body: "## 概要\n", revision: "rev-new-1" }), 201),
    );

    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      remoteMissing: true,
      client,
      syncTimings: FAST_TIMINGS,
      onArticleRecreated,
    });

    expect(alertText(host)).toContain("リモートで見つかりません");
    const recreateBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新しい記事として再作成"),
    );
    const discardBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("未同期の変更を破棄"),
    );
    expect(recreateBtn).toBeDefined();
    expect(discardBtn).toBeDefined();

    await act(async () => {
      recreateBtn?.click();
      await wait(40);
    });

    expect(postCalls).toHaveLength(1);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.body).toBe(`${remote.body}残したい文`);
    expect(onArticleRecreated).toHaveBeenCalledWith(
      expect.objectContaining({ id, revision: "rev-new-2" }),
    );
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("applies live remote updates without unmounting, defers during IME composition, and does not re-save", async () => {
    const id = "blog/live-remote.md";
    await clearUnsyncedChange(id);
    const initial = makeDoc({ id, body: "最初\n", revision: "rev-1" });
    const { client, patchCalls } = createFakeClient(async () =>
      jsonOk(makeDoc({ id, revision: "rev-99" })),
    );

    const mounted = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: initial,
      client,
      syncTimings: FAST_TIMINGS,
    });

    // Non-composing remote update applies immediately and does not trigger local/remote save.
    await mounted.rerender({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id, body: "CLI更新\n", revision: "rev-2" }),
      client,
      syncTimings: FAST_TIMINGS,
    });
    expect(mounted.handle.getMarkdown()).toBe("CLI更新\n");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 50));
    expect(patchCalls).toHaveLength(0);
    expect(await loadUnsyncedChange(id)).toBeUndefined();

    // Simulate IME composition active: remote update must wait until composition ends.
    Object.defineProperty(mounted.view, "composing", { configurable: true, get: () => true });
    await mounted.rerender({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id, body: "CLI再更新\n", revision: "rev-3" }),
      client,
      syncTimings: FAST_TIMINGS,
    });
    expect(mounted.handle.getMarkdown()).toBe("CLI更新\n");

    Object.defineProperty(mounted.view, "composing", { configurable: true, get: () => false });
    await act(async () => {
      mounted.view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
      await wait(20);
    });
    expect(mounted.handle.getMarkdown()).toBe("CLI再更新\n");
    expect(patchCalls).toHaveLength(0);
  });

  it("warns and pauses auto-save when another tab edits the same article via BroadcastChannel", async () => {
    const id = "blog/multitab.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );

    const { host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await act(async () => {
      otherTab.postMessage({ type: "local-edit", tabId: "other-tab", articleId: id });
      await wait(20);
    });

    expect(alertText(host)).toContain("別タブ");

    await typeAtEnd(view, "自タブ");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 60));
    // Auto-save stays paused while another tab is editing.
    expect(patchCalls).toHaveLength(0);

    // Once the other tab completes sync, revision follows and pause clears.
    await act(async () => {
      otherTab.postMessage({
        type: "synced",
        tabId: "other-tab",
        articleId: id,
        doc: makeDoc({ id, body: "他タブ保存\n", revision: "rev-2" }),
      });
      await wait(20);
    });

    expect(alertText(host)).not.toContain("別タブ");
  });

  it("flushes remote save within remoteSaveMaxWaitMs during continuous typing", async () => {
    const id = "blog/remote-maxwait.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );

    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: {
        ...FAST_TIMINGS,
        remoteSaveDelayMs: 120,
        remoteSaveMaxWaitMs: 90,
      },
    });

    await typeAtEnd(view, "1");
    await act(() => wait(55));
    await typeAtEnd(view, "2");
    await act(() => wait(60));

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.body).toBe(`${remote.body}12`);
  });

  it("stops retrying on 500 UPSTREAM_MISCONFIGURED and 426 INCOMPATIBLE_API_VERSION", async () => {
    for (const [status, code] of [
      [500, "UPSTREAM_MISCONFIGURED"],
      [426, "INCOMPATIBLE_API_VERSION"],
    ] as const) {
      const id = `blog/fatal-${status}.md`;
      await clearUnsyncedChange(id);
      const remote = makeDoc({ id });
      const onFatalSyncError = vi.fn();
      const { client, patchCalls } = createFakeClient(() => jsonErr(status, code, `${code} msg`));

      const mounted = await mountEditor({
        articleId: id,
        articleType: "blog",
        remote,
        client,
        syncTimings: FAST_TIMINGS,
        onFatalSyncError,
      });

      await typeAtEnd(mounted.view, "x");
      await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + FAST_TIMINGS.backoffInitialMs + 60));

      expect(patchCalls).toHaveLength(1);
      expect(onFatalSyncError).toHaveBeenCalledWith(code, `${code} msg`);
      expect(alertText(mounted.host)).toContain(code);
      await mounted.close();
    }
  });

  it("auto-resolves unsynced state when a remote update matches local text, or pauses on divergence", async () => {
    const matchId = "blog/match-remote.md";
    await clearUnsyncedChange(matchId);
    const initial = makeDoc({ id: matchId, body: "元\n", revision: "rev-1" });
    const { client, patchCalls } = createFakeClient(() =>
      jsonOk(makeDoc({ id: matchId, revision: "rev-9" })),
    );

    const matched = await mountEditor({
      articleId: matchId,
      articleType: "blog",
      remote: initial,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000 },
    });
    await typeAtEnd(matched.view, "同じ");
    await act(() => wait(FAST_TIMINGS.localSaveDelayMs + 30));
    expect(await loadUnsyncedChange(matchId)).toBeDefined();

    await matched.rerender({
      articleId: matchId,
      articleType: "blog",
      remote: makeDoc({ id: matchId, body: "元\n同じ", revision: "rev-2" }),
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000 },
    });
    await act(() => wait(30));

    expect(await loadUnsyncedChange(matchId)).toBeUndefined();
    expect(matched.host.textContent).toContain("リモートと一致");
    await matched.close();

    const divergeId = "blog/diverge-remote.md";
    await clearUnsyncedChange(divergeId);
    const divergeInit = makeDoc({ id: divergeId, body: "元\n", revision: "rev-1" });
    const diverged = await mountEditor({
      articleId: divergeId,
      articleType: "blog",
      remote: divergeInit,
      client,
      syncTimings: FAST_TIMINGS,
    });
    await typeAtEnd(diverged.view, "ローカル");

    await diverged.rerender({
      articleId: divergeId,
      articleType: "blog",
      remote: makeDoc({ id: divergeId, body: "別端末\n", revision: "rev-2" }),
      client,
      syncTimings: FAST_TIMINGS,
    });
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 50));

    expect(patchCalls).toHaveLength(0);
    expect(alertText(diverged.host)).toContain("リモートが更新されています");
  });

  it("shows only deletion notice on 404 without unsynced changes, and clears IndexedDB on discard", async () => {
    const cleanId = "blog/clean-404.md";
    await clearUnsyncedChange(cleanId);
    const { client } = createFakeClient(() => jsonErr(404, "NOT_FOUND", "Missing"));

    const clean = await mountEditor({
      articleId: cleanId,
      articleType: "blog",
      remote: makeDoc({ id: cleanId }),
      remoteMissing: true,
      client,
      syncTimings: FAST_TIMINGS,
    });
    expect(alertText(clean.host)).toContain("削除または移動されました");
    expect(
      [...clean.host.querySelectorAll("button")].some((b) => b.textContent?.includes("再作成")),
    ).toBe(false);
    await clean.close();

    const dirtyId = "blog/discard-404.md";
    await clearUnsyncedChange(dirtyId);
    const dirtyRemote = makeDoc({ id: dirtyId });
    await recordEdit(
      dirtyId,
      { body: `${dirtyRemote.body}破棄対象`, frontmatterRaw: dirtyRemote.frontmatterRaw },
      dirtyRemote,
      dirtyRemote.revision,
    );

    const dirty = await mountEditor({
      articleId: dirtyId,
      articleType: "blog",
      remote: dirtyRemote,
      remoteMissing: true,
      client,
      syncTimings: FAST_TIMINGS,
    });
    Object.assign(window, { confirm: vi.fn(() => true) });
    const discardBtn = [...dirty.host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("未同期の変更を破棄"),
    );
    await act(async () => {
      discardBtn?.click();
      await wait(30);
    });

    expect(await loadUnsyncedChange(dirtyId)).toBeUndefined();
    expect(dirty.handle.getMarkdown()).toBe(dirtyRemote.body);
    // Still missing on remote: must show missing state and list guidance, not "リモートと一致".
    expect(dirty.host.textContent).toContain("リモートに記事なし");
    expect(dirty.host.textContent).not.toContain("リモートと一致");
    expect(dirty.host.querySelector('a[href="/edit"]')).not.toBeNull();
    expect(alertText(dirty.host)).toContain("削除または移動されました");
  });

  it("detects another tab opening the same article, preserves IndexedDB while other tab edits, and clears stale badge on matched resume", async () => {
    const id = "blog/tab-open-and-idb.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}他タブの保存`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );

    const { client } = createFakeClient(async () => jsonOk(remote));
    const tabB = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000 },
    });

    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    // Another tab opens idle -> status message shows.
    await act(async () => {
      otherTab.postMessage({ type: "opened", tabId: "tab-idle", articleId: id });
      await wait(20);
    });
    expect(tabB.host.querySelector('[role="status"]')?.textContent).toContain("別タブ");

    // Another tab has unsynced edits -> alert shows and local typing must not overwrite IndexedDB.
    await act(async () => {
      otherTab.postMessage({
        type: "presence",
        // Sorts before any generated tab id, so this tab yields the article.
        tabId: "\u0000-tab-editing",
        articleId: id,
        hasUnsynced: true,
      });
      await wait(20);
    });
    expect(alertText(tabB.host)).toContain("IndexedDB");

    await typeAtEnd(tabB.view, "上書きしてはいけない文");
    await act(() => wait(FAST_TIMINGS.localSaveMaxWaitMs + 40));
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}他タブの保存`);
    await tabB.close();

    // Reopen when local matches remote -> clears IndexedDB and notifies onUnsyncedChange(id, false).
    const matchId = "blog/resume-clear-badge.md";
    const matchRemote = makeDoc({ id: matchId, revision: "rev-2" });
    await recordEdit(
      matchId,
      { body: matchRemote.body, frontmatterRaw: matchRemote.frontmatterRaw },
      { ...matchRemote, body: "送信前の本文\n", revision: "rev-1" },
      "rev-1",
    );
    expect(await loadUnsyncedChange(matchId)).toBeDefined();
    const onUnsyncedChange = vi.fn();
    await mountEditor({
      articleId: matchId,
      articleType: "blog",
      remote: matchRemote,
      onUnsyncedChange,
    });
    expect(onUnsyncedChange).toHaveBeenCalledWith(matchId, false);
    expect(await loadUnsyncedChange(matchId)).toBeUndefined();
  });

  it("stops GitHub auto-save while keeping IndexedDB when syncPausedReason is auth", async () => {
    const id = "blog/paused-auth.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async () => jsonOk(remote));

    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncPausedReason: "auth",
      syncTimings: FAST_TIMINGS,
    });

    await typeAtEnd(view, "保持される編集");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 50));

    expect(patchCalls).toHaveLength(0);
    expect(alertText(host)).toContain("再ログイン");
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}保持される編集`);
  });

  it("saves what was typed while another tab held the article once that tab lets go", async () => {
    const id = "blog/other-tab-released.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });
    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await act(async () => {
      otherTab.postMessage({ type: "local-edit", tabId: "other-tab", articleId: id });
      await wait(20);
    });
    await typeAtEnd(view, "自タブ");
    await act(async () => {
      otherTab.postMessage({ type: "cleared", tabId: "other-tab", articleId: id });
      await wait(FAST_TIMINGS.localSaveDelayMs + 20);
    });

    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}自タブ`);
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
    expect(patchCalls.at(-1)?.body).toBe(`${remote.body}自タブ`);
  });

  it("stops waiting for another tab that went silent without saying goodbye", async () => {
    const id = "blog/other-tab-crashed.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, otherTabTimeoutMs: 150 },
    });
    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await act(async () => {
      otherTab.postMessage({ type: "local-edit", tabId: "crashed-tab", articleId: id });
      await wait(20);
    });
    await typeAtEnd(view, "取り残さない");
    expect(alertText(host)).toContain("別タブ");

    await act(() => wait(300));

    expect(alertText(host)).not.toContain("別タブ");
    expect(patchCalls.at(-1)?.body).toBe(`${remote.body}取り残さない`);
  });

  it("does not let undo revert a change that arrived from another device", async () => {
    const id = "blog/undo-remote.md";
    await clearUnsyncedChange(id);
    const { client } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
    );
    const props = {
      articleId: id,
      articleType: "blog" as const,
      client,
      syncTimings: FAST_TIMINGS,
    };
    const editor = await mountEditor({ ...props, remote: makeDoc({ id, body: "元\n" }) });

    await editor.rerender({
      ...props,
      remote: makeDoc({ id, body: "別端末\n", revision: "rev-2" }),
    });
    await act(() => wait(20));
    await act(async () => {
      undo(editor.view);
    });

    expect(editor.handle.getMarkdown()).toBe("別端末\n");
  });

  it("resumes auto-save after an outage even when an edit returned to the remote text", async () => {
    const id = "blog/unavailable-then-revert.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    let calls = 0;
    const { client, patchCalls } = createFakeClient(async (input) => {
      calls += 1;
      return calls === 1
        ? jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down", { retryAfterSeconds: 60 })
        : jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" }));
    });
    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await typeAtEnd(view, "あ");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
    expect(patchCalls).toHaveLength(1);

    await act(async () => {
      const end = view.state.doc.length;
      view.dispatch({ changes: { from: end - 1, to: end, insert: "" } });
    });
    await typeAtEnd(view, "い");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));

    expect(patchCalls.at(-1)?.body).toBe(`${remote.body}い`);
  });

  it("keeps the edits under the recreated article when saving into it fails", async () => {
    const id = "blog/recreate-patch-fails.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}失いたくない`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );
    const recreatedId = "blog/recreate-patch-fails-2.md";
    const onArticleRecreated = vi.fn();
    const { client } = createFakeClient(
      async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down"),
      async () =>
        jsonOk(makeDoc({ id: recreatedId, body: "## 概要\n", revision: "rev-new-1" }), 201),
    );
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      remoteMissing: true,
      client,
      syncTimings: FAST_TIMINGS,
      onArticleRecreated,
    });

    const recreateBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新しい記事として再作成"),
    );
    await act(async () => {
      recreateBtn?.click();
      await wait(40);
    });

    expect(onArticleRecreated).toHaveBeenCalledWith(expect.objectContaining({ id: recreatedId }));
    expect((await loadUnsyncedChange(recreatedId))?.body).toBe(`${remote.body}失いたくない`);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("asks before discarding unsynced edits of an article missing on the remote", async () => {
    const id = "blog/discard-confirm.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}まだ要る`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );
    const confirm = vi.fn(() => false);
    Object.assign(window, { confirm });
    const { client } = createFakeClient(async () => jsonErr(404, "NOT_FOUND", "Missing"));
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      remoteMissing: true,
      client,
    });

    const discardBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("未同期の変更を破棄"),
    );
    await act(async () => {
      discardBtn?.click();
      await wait(20);
    });

    expect(confirm).toHaveBeenCalled();
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}まだ要る`);
  });

  it("keeps the edits when recreating under the same id fails to save into the new draft", async () => {
    const id = "blog/recreate-same-id.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}同じIDで残す`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );
    const onArticleRecreated = vi.fn();
    const { client } = createFakeClient(
      async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down"),
      async () => jsonOk(makeDoc({ id, body: "## 概要\n", revision: "rev-new-1" }), 201),
    );
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      remoteMissing: true,
      client,
      syncTimings: FAST_TIMINGS,
      onArticleRecreated,
    });

    const recreateBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新しい記事として再作成"),
    );
    await act(async () => {
      recreateBtn?.click();
      await wait(40);
    });

    expect(onArticleRecreated).toHaveBeenCalled();
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}同じIDで残す`);
  });

  it("keeps the article when another tab with a higher id claims it after both typed", async () => {
    const id = "blog/mutual-lock.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });
    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await typeAtEnd(view, "先に入力");
    // "\uffff" sorts after any generated tab id, so this tab wins the tie.
    await act(async () => {
      otherTab.postMessage({ type: "local-edit", tabId: "\uffff-other", articleId: id });
      await wait(FAST_TIMINGS.remoteSaveDelayMs + 40);
    });

    expect(patchCalls.at(-1)?.body).toBe(`${remote.body}先に入力`);
  });
});

describe("classifySyncError", () => {
  it("stops syncing on 403 instead of retrying, as access will not come back by itself", () => {
    expect(classifySyncError({ status: 403, code: "FORBIDDEN" })).toEqual({ kind: "auth" });
  });
});
