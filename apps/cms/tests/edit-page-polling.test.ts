// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { createCmsRpcClient } from "@cms/api-contract/client";
import {
  type ArticleDocument,
  type ArticleSummary,
  type ArticleSyncState,
  CMS_API_VERSION,
  createApiErrorBody,
} from "@cms/api-contract/schemas";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clearUnsyncedChange, loadUnsyncedChange, recordEdit } from "@/lib/unsynced-changes";
import EditPage from "@/pages/edit";
import { wait } from "./test-utils";
import { typeText } from "./type-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

function jsonOk<T>(data: T, extra?: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify({ data, ...extra }), {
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

function makeDoc(id: string, body: string, revision: string, hasDraft = true): ArticleDocument {
  const slug = id.split("/").at(-1)?.replace(/\.md$/, "") ?? id;
  return {
    id,
    type: "blog",
    slug,
    title: slug,
    tags: [],
    status: hasDraft ? "draft" : "published",
    hasDraft,
    onMain: !hasDraft,
    revision,
    updatedAt: "2026-12-06T00:00:00.000Z",
    updatedBy: "web",
    body,
    frontmatterRaw: `title: ${slug}\nslug: ${slug}\n`,
    ref: hasDraft ? "draft" : "main",
  };
}

function toSummary(doc: ArticleDocument): ArticleSummary {
  const { body: _b, frontmatterRaw: _f, ref: _r, ...summary } = doc;
  return summary;
}

class FakeBackend {
  mainVersion = "main-v1";
  docs = new Map<string, ArticleDocument>([
    ["blog/open.md", makeDoc("blog/open.md", "初期本文\n", "rev-open-1")],
    ["blog/other.md", makeDoc("blog/other.md", "別記事\n", "rev-other-1")],
  ]);
  backlinks: ArticleSummary[] = [];
  counts = { list: 0, syncState: 0, item: 0, backlinks: 0, patch: 0, discard: 0 };
  syncStateOverride: (() => Response) | null = null;
  listOverride: (() => Response | Promise<Response>) | null = null;
  itemNotFound = false;

  getSyncState(): ArticleSyncState {
    const drafts: Record<string, string> = {};
    for (const [id, doc] of this.docs) {
      if (doc.hasDraft) {
        drafts[id] = doc.revision;
      }
    }
    return { mainVersion: this.mainVersion, drafts };
  }

  createClient() {
    return createCmsRpcClient("http://cms.local", {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        const method = init?.method ?? "GET";

        if (url.pathname === "/api/articles" && method === "GET") {
          this.counts.list += 1;
          if (this.listOverride) {
            return this.listOverride();
          }
          const items = [...this.docs.values()].map(toSummary);
          return jsonOk(items, { meta: { total: items.length, nextCursor: null } });
        }
        if (url.pathname === "/api/articles/sync-state" && method === "GET") {
          this.counts.syncState += 1;
          if (this.syncStateOverride) {
            return this.syncStateOverride();
          }
          return jsonOk(this.getSyncState());
        }
        if (url.pathname === "/api/articles/item" && method === "GET") {
          this.counts.item += 1;
          const id = url.searchParams.get("id") ?? "";
          const doc = this.docs.get(id);
          if (!doc || this.itemNotFound) {
            return jsonErr(404, "NOT_FOUND", "Not found");
          }
          return jsonOk(doc);
        }
        if (url.pathname === "/api/articles/backlinks" && method === "GET") {
          this.counts.backlinks += 1;
          return jsonOk(this.backlinks);
        }
        if (url.pathname === "/api/articles/discard" && method === "POST") {
          this.counts.discard += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as { id: string; revision: string };
          const current = this.docs.get(body.id);
          if (!current) {
            return jsonErr(404, "NOT_FOUND", "Not found");
          }
          if (current.revision !== body.revision) {
            return jsonErr(409, "REVISION_CONFLICT", "Conflict");
          }
          const article = makeDoc(body.id, "公開本文\n", "rev-main", false);
          this.docs.set(body.id, article);
          return jsonOk({ id: body.id, lifecycleId: "lc-1", article });
        }
        if (url.pathname === "/api/articles/item" && method === "PATCH") {
          this.counts.patch += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            id: string;
            revision: string;
            body?: string;
            frontmatterRaw?: string;
          };
          const current = this.docs.get(body.id);
          if (!current) {
            return jsonErr(404, "NOT_FOUND", "Not found");
          }
          if (current.revision !== body.revision) {
            return jsonErr(409, "REVISION_CONFLICT", "Conflict");
          }
          const updated: ArticleDocument = {
            ...current,
            body: body.body ?? current.body,
            frontmatterRaw: body.frontmatterRaw ?? current.frontmatterRaw,
            hasDraft: true,
            ref: "draft",
            revision: `${current.revision}-next`,
          };
          this.docs.set(body.id, updated);
          return jsonOk(updated);
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      },
    });
  }
}

async function mountEditPage(
  backend: FakeBackend,
  options: {
    articleId?: string | null;
    pollIntervalMs?: number;
    remoteSaveDelayMs?: number;
  } = {},
) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = backend.createClient();

  await act(async () => {
    root.render(
      createElement(EditPage, {
        client,
        initialArticleId: options.articleId ?? "blog/open.md",
        pollIntervalMs: options.pollIntervalMs ?? 60,
        syncTimings: {
          localSaveDelayMs: 20,
          localSaveMaxWaitMs: 60,
          remoteSaveDelayMs: options.remoteSaveDelayMs ?? 40,
          remoteSaveMaxWaitMs: 120,
          backoffInitialMs: 40,
          backoffMaxMs: 160,
        },
      }),
    );
  });

  for (let i = 0; i < 60 && !host.querySelector(".cm-content"); i += 1) {
    await act(() => wait(10));
  }

  cleanups.push(async () => {
    await act(async () => root.unmount());
    host.remove();
    await wait(20);
  });

  return { host };
}

describe("EditPage common polling and selective refetch", () => {
  it("fetches sync-state on mount and avoids extra fetches when nothing changed", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    await mountEditPage(backend, { pollIntervalMs: 50 });

    const afterLoad = { ...backend.counts };
    expect(afterLoad.list).toBe(1);
    expect(afterLoad.syncState).toBeGreaterThanOrEqual(1);
    expect(afterLoad.item).toBe(1);
    expect(afterLoad.backlinks).toBe(1);

    await act(() => wait(130));
    expect(backend.counts.syncState).toBeGreaterThan(afterLoad.syncState);
    expect(backend.counts.list).toBe(afterLoad.list);
    expect(backend.counts.item).toBe(afterLoad.item);
    expect(backend.counts.backlinks).toBe(afterLoad.backlinks);
  });

  it("checks the open article on the first poll when the sync state could not be read on opening", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    backend.syncStateOverride = () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down");
    const { host } = await mountEditPage(backend, { pollIntervalMs: 50 });

    backend.docs.set(
      "blog/open.md",
      makeDoc("blog/open.md", "開いた後の別端末の変更\n", "rev-open-2"),
    );
    backend.syncStateOverride = null;
    await act(() => wait(250));

    expect(host.querySelector(".cm-content")?.textContent).toContain("開いた後の別端末の変更");
  });

  it("locks the slug of a published article even when the list cannot be read", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    backend.docs.set("blog/open.md", makeDoc("blog/open.md", "公開中\n", "rev-open-1", false));
    backend.listOverride = () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down");
    const { host } = await mountEditPage(backend);

    const slugLabel = [...host.querySelectorAll("label")].find(
      (label) => label.textContent?.trim() === "slug",
    );
    expect(slugLabel?.control).toMatchObject({ readOnly: true });
  });

  it("refetches only the list when another article draft changes", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    await mountEditPage(backend, { pollIntervalMs: 50 });

    const before = { ...backend.counts };
    backend.docs.set("blog/other.md", makeDoc("blog/other.md", "更新\n", "rev-other-2"));

    await act(() => wait(80));
    expect(backend.counts.list).toBe(before.list + 1);
    expect(backend.counts.item).toBe(before.item);
    expect(backend.counts.backlinks).toBe(before.backlinks);
  });

  it("refetches item and updates editor live when the open draft changes remotely, without polling backlinks", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    const { host } = await mountEditPage(backend, { pollIntervalMs: 50 });

    const before = { ...backend.counts };
    backend.docs.set("blog/open.md", makeDoc("blog/open.md", "CLIから更新\n", "rev-open-2"));

    await act(() => wait(80));
    expect(backend.counts.list).toBe(before.list + 1);
    expect(backend.counts.item).toBe(before.item + 1);
    expect(backend.counts.backlinks).toBe(before.backlinks);
    expect(host.querySelector(".cm-content")?.textContent).toContain("CLIから更新");

    const backlinksTab = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "バックリンク",
    );
    await act(async () => {
      backlinksTab?.click();
      await wait(30);
    });
    expect(backend.counts.backlinks).toBe(before.backlinks + 1);
  });

  it("refetches list on mainVersion change and fetches item only if the open article revision changed", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    await mountEditPage(backend, { pollIntervalMs: 50 });

    const before = { ...backend.counts };
    backend.mainVersion = "main-v2";
    await act(() => wait(80));
    expect(backend.counts.list).toBe(before.list + 1);
    expect(backend.counts.item).toBe(before.item);

    backend.mainVersion = "main-v3";
    backend.docs.set(
      "blog/open.md",
      makeDoc("blog/open.md", "公開後の内容\n", "rev-main-3", false),
    );
    await act(() => wait(80));
    expect(backend.counts.list).toBe(before.list + 2);
    expect(backend.counts.item).toBe(before.item + 1);
  });

  it("marks remoteMissing and preserves unsynced local text when the open article disappears remotely", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    const { host } = await mountEditPage(backend, { pollIntervalMs: 50, remoteSaveDelayMs: 5_000 });
    const contentDom = host.querySelector(".cm-content") as HTMLElement;
    const { EditorView } = await import("@codemirror/view");
    const view = EditorView.findFromDOM(contentDom);
    if (!view) throw new Error("view missing");

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "未保存テキスト");
    });

    backend.docs.delete("blog/open.md");
    backend.mainVersion = "main-v2";

    await act(() => wait(80));
    expect(host.textContent).toContain("リモートで見つかりません");
    expect(host.textContent).toContain("未保存テキスト");
  });

  it("does not refetch the open article after saving from this tab", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    const { host } = await mountEditPage(backend, { pollIntervalMs: 60, remoteSaveDelayMs: 30 });
    const contentDom = host.querySelector(".cm-content") as HTMLElement;
    const { EditorView } = await import("@codemirror/view");
    const view = EditorView.findFromDOM(contentDom);
    if (!view) throw new Error("view missing");

    const beforeItem = backend.counts.item;
    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "自タブ保存");
    });
    await act(() => wait(120));

    expect(backend.counts.patch).toBe(1);
    expect(backend.counts.item).toBe(beforeItem);

    expect(backend.counts.list).toBe(1);
    const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      search,
      "自タブ保存",
    );
    act(() => search.dispatchEvent(new Event("input", { bubbles: true })));
    expect(host.querySelector('li a[href*="open.md"]')).not.toBeNull();
  });

  it("pauses polling while hidden and polls immediately when visible again", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    await mountEditPage(backend, { pollIntervalMs: 40 });

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await wait(10);
    });
    const whileHiddenStart = backend.counts.syncState;
    await act(() => wait(120));
    expect(backend.counts.syncState).toBe(whileHiddenStart);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await wait(20);
    });
    expect(backend.counts.syncState).toBeGreaterThan(whileHiddenStart);
  });

  it("stops polling on 401/500/426 and backs off 503 until online recovery", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend503 = new FakeBackend();
    backend503.syncStateOverride = () =>
      jsonErr(503, "UPSTREAM_UNAVAILABLE", "Busy", { retryAfterSeconds: 60 });
    const mounted503 = await mountEditPage(backend503, { pollIntervalMs: 40 });

    await act(() => wait(70));
    const afterFailure = backend503.counts.syncState;
    expect(mounted503.host.textContent).toContain("再試行");

    backend503.syncStateOverride = null;
    backend503.docs.set("blog/other.md", makeDoc("blog/other.md", "復帰\n", "rev-other-9"));
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await wait(30);
    });
    expect(backend503.counts.syncState).toBeGreaterThan(afterFailure);

    for (const [status, code] of [
      [401, "UNAUTHORIZED"],
      [500, "UPSTREAM_MISCONFIGURED"],
      [426, "INCOMPATIBLE_API_VERSION"],
    ] as const) {
      const backendFatal = new FakeBackend();
      await mountEditPage(backendFatal, { pollIntervalMs: 40 });
      backendFatal.syncStateOverride = () => jsonErr(status, code, `${code} err`);

      await act(() => wait(60));
      const stoppedCount = backendFatal.counts.syncState;
      await act(() => wait(110));
      expect(backendFatal.counts.syncState).toBe(stoppedCount);
    }
  });

  it("recovers unsynced edits on direct 404 load and shows list guidance when no unsynced edits exist", async () => {
    const missingDirtyId = "blog/direct-404-dirty.md";
    await clearUnsyncedChange(missingDirtyId);
    const baseDoc = makeDoc(missingDirtyId, "元\n", "rev-1");
    await recordEdit(
      missingDirtyId,
      { body: "端末だけの下書き\n", frontmatterRaw: baseDoc.frontmatterRaw },
      baseDoc,
      "rev-1",
    );

    const backendDirty = new FakeBackend();
    const dirtyPage = await mountEditPage(backendDirty, {
      articleId: missingDirtyId,
      pollIntervalMs: 5_000,
    });
    expect(dirtyPage.host.textContent).toContain("端末だけの下書き");
    expect(dirtyPage.host.textContent).toContain("新しい記事として再作成");
    expect(dirtyPage.host.textContent).toContain("端末内の未同期の変更を破棄");

    const missingCleanId = "blog/direct-404-clean.md";
    await clearUnsyncedChange(missingCleanId);
    const backendClean = new FakeBackend();
    const cleanHost = document.createElement("div");
    document.body.append(cleanHost);
    const cleanRoot = createRoot(cleanHost);
    cleanups.push(async () => {
      await act(async () => cleanRoot.unmount());
      cleanHost.remove();
    });
    await act(async () => {
      cleanRoot.render(
        createElement(EditPage, {
          client: backendClean.createClient(),
          initialArticleId: missingCleanId,
          pollIntervalMs: 5_000,
        }),
      );
    });
    for (let i = 0; i < 40 && !cleanHost.textContent?.includes("見つかりません"); i += 1) {
      await act(() => wait(10));
    }
    expect(cleanHost.textContent).toContain("記事が見つかりません");
    expect(cleanHost.querySelector('a[href="/edit"]')).not.toBeNull();
  });

  it("stops ArticleEditor autosave when polling receives 401 and keeps syncState baseline on list failure", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    const { host } = await mountEditPage(backend, { pollIntervalMs: 40, remoteSaveDelayMs: 50 });

    backend.syncStateOverride = () => jsonErr(401, "UNAUTHORIZED", "Session expired");
    await act(() => wait(60));

    const contentDom = host.querySelector(".cm-content") as HTMLElement;
    const { EditorView } = await import("@codemirror/view");
    const view = EditorView.findFromDOM(contentDom);
    if (!view) throw new Error("view missing");
    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "401後");
    });
    await act(() => wait(90));
    expect(backend.counts.patch).toBe(0);
    expect((await loadUnsyncedChange("blog/open.md"))?.body).toContain("401後");

    const backendListFail = new FakeBackend();
    await clearUnsyncedChange("blog/open.md");
    const listFailPage = await mountEditPage(backendListFail, { pollIntervalMs: 40 });
    backendListFail.docs.set(
      "blog/other.md",
      makeDoc("blog/other.md", "再取得される\n", "rev-other-2"),
    );
    let listFailures = 0;
    backendListFail.listOverride = () => {
      listFailures += 1;
      if (listFailures === 1) {
        return jsonErr(503, "UPSTREAM_UNAVAILABLE", "List failed");
      }
      return jsonErr(401, "UNAUTHORIZED", "List expired");
    };

    for (let i = 0; i < 40 && listFailures < 1; i += 1) {
      await act(() => wait(5));
    }
    expect(listFailPage.host.textContent).toContain("再試行");

    for (let i = 0; i < 60 && listFailures < 2; i += 1) {
      await act(() => wait(5));
    }
    expect(listFailures).toBe(2);
    const stoppedSyncCount = backendListFail.counts.syncState;
    await act(() => wait(120));
    expect(backendListFail.counts.syncState).toBe(stoppedSyncCount);
    expect(listFailPage.host.textContent).toContain("認証が切れています");
    expect(listFailPage.host.textContent?.match(/認証が切れています/g)).toHaveLength(1);
  });

  it("shows the article list as loading, not empty, while the first fetch is in flight", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    let resolveList: (response: Response) => void = () => {};
    const pendingList = new Promise<Response>((resolve) => {
      resolveList = resolve;
    });
    backend.listOverride = () => pendingList;

    const { host } = await mountEditPage(backend, { pollIntervalMs: 60_000 });

    expect(host.querySelector(".cm-content")).not.toBeNull();
    expect(host.textContent).toContain("読み込み中…");
    expect(host.textContent).not.toContain("この種別の記事はありません。");

    await act(async () => {
      resolveList(jsonOk([], { meta: { total: 0, nextCursor: null } }));
      await wait(50);
    });
    expect(host.textContent).not.toContain("読み込み中…");
    expect(host.textContent).toContain("この種別の記事はありません。");
  });

  it("navigates after a draft discard without asking a second leave confirmation", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    const { host } = await mountEditPage(backend, { pollIntervalMs: 60, remoteSaveDelayMs: 5_000 });
    const contentDom = host.querySelector(".cm-content") as HTMLElement;
    const { EditorView } = await import("@codemirror/view");
    const view = EditorView.findFromDOM(contentDom);
    if (!view) throw new Error("view missing");

    const putSpy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new DOMException("broken", "UnknownError");
    });
    try {
      await act(async () => {
        view.dispatch({ selection: { anchor: view.state.doc.length } });
        typeText(view, "破棄前の入力");
        await wait(80);
      });
    } finally {
      putSpy.mockRestore();
    }
    expect(host.textContent).toContain("端末に保存できませんでした");

    const confirm = vi.fn(() => true);
    Object.assign(window, { confirm });
    const discardButton = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "下書きを破棄",
    );
    expect(discardButton).toBeDefined();
    await act(async () => {
      discardButton?.click();
      await wait(120);
    });

    expect(backend.counts.discard).toBe(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.href).toContain("/edit?id=blog%2Fopen.md");
  });

  it("does not revert the open article when a GET started before a save resolves afterwards", async () => {
    await clearUnsyncedChange("blog/open.md");
    const backend = new FakeBackend();
    let releaseStaleItem: ((response: Response) => void) | null = null;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    let itemGetCount = 0;
    let holdItemGet = true;
    let advertisedDraftRev = "rev-open-1";
    const gatedClient = createCmsRpcClient("http://cms.local", {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        const method = init?.method ?? "GET";
        if (url.pathname === "/api/articles" && method === "GET") {
          backend.counts.list += 1;
          const items = [...backend.docs.values()].map(toSummary);
          return jsonOk(items, { meta: { total: items.length, nextCursor: null } });
        }
        if (url.pathname === "/api/articles/sync-state" && method === "GET") {
          backend.counts.syncState += 1;
          const state = backend.getSyncState();
          return jsonOk({
            ...state,
            drafts: { ...state.drafts, "blog/open.md": advertisedDraftRev },
          });
        }
        if (url.pathname === "/api/articles/item" && method === "GET") {
          itemGetCount += 1;
          backend.counts.item += 1;
          const doc = backend.docs.get(url.searchParams.get("id") ?? "");
          if (itemGetCount === 2 && holdItemGet) {
            holdItemGet = false;
            return new Promise<Response>((resolve) => {
              releaseStaleItem = resolve;
            });
          }
          return doc ? jsonOk(doc) : jsonErr(404, "NOT_FOUND", "Not found");
        }
        if (url.pathname === "/api/articles/backlinks" && method === "GET") {
          return jsonOk([]);
        }
        if (url.pathname === "/api/articles/item" && method === "PATCH") {
          backend.counts.patch += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            id: string;
            revision: string;
            body?: string;
            frontmatterRaw?: string;
          };
          const current = backend.docs.get(body.id);
          if (!current) {
            return jsonErr(404, "NOT_FOUND", "Not found");
          }
          if (current.revision !== body.revision) {
            return jsonErr(409, "REVISION_CONFLICT", "Conflict");
          }
          const updated: ArticleDocument = {
            ...current,
            body: body.body ?? current.body,
            frontmatterRaw: body.frontmatterRaw ?? current.frontmatterRaw,
            hasDraft: true,
            ref: "draft",
            revision: "rev-open-2",
          };
          backend.docs.set(body.id, updated);
          advertisedDraftRev = updated.revision;
          return jsonOk(updated);
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      },
    });

    await act(async () => {
      root.render(
        createElement(EditPage, {
          client: gatedClient,
          initialArticleId: "blog/open.md",
          pollIntervalMs: 120,
          syncTimings: {
            localSaveDelayMs: 20,
            localSaveMaxWaitMs: 60,
            remoteSaveDelayMs: 40,
            remoteSaveMaxWaitMs: 120,
            backoffInitialMs: 40,
            backoffMaxMs: 160,
          },
        }),
      );
    });
    cleanups.push(async () => {
      await act(async () => root.unmount());
      host.remove();
      await wait(20);
    });
    for (let i = 0; i < 60 && !host.querySelector(".cm-content"); i += 1) {
      await act(() => wait(10));
    }

    // Trigger a poll GET that reads the older rev-open-1 while the server is still at rev-open-1.
    advertisedDraftRev = "rev-open-pending";
    for (let i = 0; i < 40 && !releaseStaleItem; i += 1) {
      await act(() => wait(10));
    }
    expect(releaseStaleItem).not.toBeNull();

    // Save newer local text (PATCH rev-open-1 -> rev-open-2 succeeds with version check).
    const { EditorView } = await import("@codemirror/view");
    const view = EditorView.findFromDOM(host.querySelector(".cm-content") as HTMLElement)!;
    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "新しい保存");
    });
    const saveButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.getAttribute("aria-label")?.startsWith("今すぐ保存"),
    );
    await act(async () => {
      saveButton?.click();
      await wait(10);
    });
    for (let i = 0; i < 60 && backend.counts.patch < 1; i += 1) {
      await act(() => wait(10));
    }
    expect(backend.counts.patch).toBe(1);
    expect(backend.docs.get("blog/open.md")?.revision).toBe("rev-open-2");
    for (
      let i = 0;
      i < 40 && !(host.querySelector('[role="status"]')?.textContent ?? "").startsWith("保存済み");
      i += 1
    ) {
      await act(() => wait(10));
    }

    // Now the stale rev-open-1 response that started before the save arrives.
    await act(async () => {
      releaseStaleItem?.(jsonOk(makeDoc("blog/open.md", "初期本文\n", "rev-open-1")));
      await wait(60);
    });

    expect(view.state.doc.toString()).toContain("新しい保存");
    expect(backend.docs.get("blog/open.md")?.body).toContain("新しい保存");
  });

  it("keeps rows saved by flushUnsent during the single initial article list fetch", async () => {
    const unsentId = "blog/other.md";
    const secondUnsentId = "blog/third.md";
    await clearUnsyncedChange(unsentId);
    await clearUnsyncedChange(secondUnsentId);
    const backend = new FakeBackend();
    const baseDoc = makeDoc(unsentId, "別記事\n", "rev-other-1");
    const thirdDoc = makeDoc(secondUnsentId, "三つ目\n", "rev-third-1");
    backend.docs.set(secondUnsentId, thirdDoc);
    await recordEdit(
      unsentId,
      { body: "別記事\n回収した本文", frontmatterRaw: baseDoc.frontmatterRaw },
      baseDoc,
      "rev-other-1",
    );
    await recordEdit(
      secondUnsentId,
      { body: "三つ目\n二件目の回収", frontmatterRaw: thirdDoc.frontmatterRaw },
      thirdDoc,
      "rev-third-1",
    );

    let listCallCount = 0;
    let releaseFirstList: ((res: Response) => void) | null = null;
    const baseListHandler = () => {
      const items = [...backend.docs.values()].map(
        ({ frontmatterRaw: _f, ref: _r, ...item }) => item,
      );
      return jsonOk(items, { meta: { total: items.length, nextCursor: null } });
    };
    const oldListSnapshot = baseListHandler();

    backend.listOverride = () => {
      listCallCount += 1;
      if (listCallCount === 1) {
        return new Promise<Response>((resolve) => {
          releaseFirstList = resolve;
        });
      }
      return baseListHandler();
    };

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(EditPage, {
          client: backend.createClient(),
          initialArticleId: null,
          pollIntervalMs: 60_000,
        }),
      );
    });
    cleanups.push(async () => {
      await act(async () => root.unmount());
      host.remove();
      await wait(20);
    });

    for (let i = 0; i < 60 && (backend.counts.patch < 2 || !releaseFirstList); i += 1) {
      await act(() => wait(10));
    }
    expect(backend.counts.patch).toBe(2);
    expect(releaseFirstList).not.toBeNull();
    // Wait for both flushUnsent state updates before resolving the old list.
    for (
      let i = 0;
      i < 60 &&
      ((await loadUnsyncedChange(unsentId)) !== undefined ||
        (await loadUnsyncedChange(secondUnsentId)) !== undefined);
      i += 1
    ) {
      await act(() => wait(10));
    }

    await act(async () => {
      releaseFirstList?.(oldListSnapshot);
      await wait(60);
    });

    expect(listCallCount).toBe(1);
    expect(host.querySelectorAll('li a[href*="/edit?id="]').length).toBe(3);
    const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      search,
      "回収した本文",
    );
    act(() => search.dispatchEvent(new Event("input", { bubbles: true })));
    expect(host.querySelector('li a[href*="other.md"]')).not.toBeNull();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      search,
      "二件目の回収",
    );
    act(() => search.dispatchEvent(new Event("input", { bubbles: true })));
    expect(host.querySelector('li a[href*="third.md"]')).not.toBeNull();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "");
    act(() => search.dispatchEvent(new Event("input", { bubbles: true })));
  });

  it("ignores a slow initial article list that resolves after a newer poll list", async () => {
    const backend = new FakeBackend();
    const staleList = jsonOk(
      [...backend.docs.values()].map(({ frontmatterRaw: _f, ref: _r, ...item }) => item),
      { meta: { total: 2, nextCursor: null } },
    );
    let listCalls = 0;
    let releaseFirstList: ((res: Response) => void) | null = null;
    backend.syncStateOverride = () => {
      if (backend.counts.syncState >= 2) {
        backend.docs.set("blog/newer.md", makeDoc("blog/newer.md", "新しい記事\n", "rev-newer-1"));
      }
      return jsonOk(backend.getSyncState());
    };
    backend.listOverride = () => {
      listCalls += 1;
      if (listCalls === 1) {
        return new Promise<Response>((resolve) => {
          releaseFirstList = resolve;
        });
      }
      const items = [...backend.docs.values()].map(
        ({ frontmatterRaw: _f, ref: _r, ...item }) => item,
      );
      return jsonOk(items, { meta: { total: items.length, nextCursor: null } });
    };

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(EditPage, {
          client: backend.createClient(),
          initialArticleId: null,
          pollIntervalMs: 40,
        }),
      );
    });
    cleanups.push(async () => {
      await act(async () => root.unmount());
      host.remove();
      await wait(20);
    });

    for (let i = 0; i < 200 && !releaseFirstList; i += 1) {
      await act(() => wait(10));
    }
    expect(releaseFirstList).not.toBeNull();

    // Poll adds blog/newer.md on the 2nd sync-state response while the initial list is still in flight.
    for (let i = 0; i < 200 && !host.querySelector('li a[href*="newer.md"]'); i += 1) {
      await act(() => wait(10));
    }
    expect(host.querySelector('li a[href*="newer.md"]')).not.toBeNull();
    expect(host.textContent ?? "").not.toContain("読み込み中");

    // Now the stale initial list arrives and must not overwrite the newer list or hide it.
    await act(async () => {
      releaseFirstList?.(staleList);
      await wait(40);
    });

    expect(host.querySelector('li a[href*="newer.md"]')).not.toBeNull();
    expect(host.querySelectorAll('li a[href*="/edit?id="]').length).toBe(3);
  });
});
