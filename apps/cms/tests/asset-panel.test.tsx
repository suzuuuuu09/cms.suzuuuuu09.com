// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { createCmsRpcClient, type CmsRpcClient } from "@cms/api-contract/client";
import type { IndexedAsset } from "@cms/api-contract/schemas";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { AssetPanel } from "@/components/asset-panel";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import { cleanups, FAST_TIMINGS, jsonErr, jsonOk, makeDoc, mountEditor } from "./editor-harness";
import { wait, waitFor } from "./test-utils";

const ASSET_A: IndexedAsset = {
  key: "assets/alpha-photo-1000.webp",
  scope: "draft",
  size: 512,
  contentType: "image/webp",
  uploadedAt: 1_700_000_100_000,
};
const ASSET_B: IndexedAsset = {
  key: "assets/beta-photo-2000.webp",
  scope: "draft",
  size: 2048,
  contentType: "image/webp",
  uploadedAt: 1_700_000_200_000,
};

interface RecordedRequest {
  method: string;
  url: URL;
}

interface FakeHandlers {
  list?: (url: URL) => Promise<Response> | Response;
  orphans?: (url: URL) => Promise<Response> | Response;
  deleteAsset?: (url: URL) => Promise<Response> | Response;
  rebuild?: (url: URL) => Promise<Response> | Response;
  patch?: (body: Record<string, unknown>) => Promise<Response> | Response;
}

/** Routes every asset endpoint (and the editor's article PATCH) to the test's fakes. */
function createAssetFakeClient(handlers: FakeHandlers) {
  const requests: RecordedRequest[] = [];
  const client: CmsRpcClient = createCmsRpcClient("http://cms.local", {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      requests.push({ method, url });
      if (method === "GET" && url.pathname === "/api/assets/list" && handlers.list) {
        return handlers.list(url);
      }
      if (method === "GET" && url.pathname === "/api/assets/orphans" && handlers.orphans) {
        return handlers.orphans(url);
      }
      if (method === "DELETE" && url.pathname === "/api/assets" && handlers.deleteAsset) {
        return handlers.deleteAsset(url);
      }
      if (method === "POST" && url.pathname === "/api/assets/index/rebuild" && handlers.rebuild) {
        return handlers.rebuild(url);
      }
      if (method === "PATCH" && url.pathname === "/api/articles/item" && handlers.patch) {
        return handlers.patch(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}`);
    },
  });
  return { client, requests };
}

type PanelProps = Parameters<typeof AssetPanel>[0];

async function mountPanel(initial: PanelProps) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let current = initial;
  const render = async () => {
    await act(async () => {
      root.render(createElement(AssetPanel, current));
    });
  };
  await render();
  cleanups.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  return {
    host,
    rerender: async (next: Partial<PanelProps>) => {
      current = { ...current, ...next };
      await render();
    },
  };
}

function exactButton(host: HTMLElement, label: string, within?: HTMLElement): HTMLButtonElement {
  const scope = within ?? host;
  const found = [...scope.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === label,
  );
  if (!found) {
    throw new Error(`no button "${label}"`);
  }
  return found;
}

function itemFor(host: HTMLElement, basename: string): HTMLLIElement {
  const found = [...host.querySelectorAll("li")].find((li) => li.textContent?.includes(basename));
  if (!found) {
    throw new Error(`no item for ${basename}`);
  }
  return found;
}

async function settle(ms = 30) {
  await act(async () => {
    await wait(ms);
  });
}

function typeIntoSearch(host: HTMLElement, value: string) {
  const input = host.querySelector<HTMLInputElement>('input[placeholder="ファイル名で検索"]');
  if (!input) {
    throw new Error("search input not found");
  }
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function listRequests(requests: RecordedRequest[]) {
  return requests.filter((request) => request.url.pathname === "/api/assets/list");
}

function orphanRequests(requests: RecordedRequest[]) {
  return requests.filter((request) => request.url.pathname === "/api/assets/orphans");
}

/** A response the test resolves by hand, to control arrival order precisely. */
function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("asset panel (ADR-072 PR 2)", () => {
  it("calls no API while inactive, then lists thumbnails and names once active", async () => {
    const { client, requests } = createAssetFakeClient({
      list: () => jsonOk([ASSET_A, ASSET_B]),
    });
    const { host, rerender } = await mountPanel({
      client,
      active: false,
      onInsert: () => true,
    });
    await settle(50);
    expect(requests).toHaveLength(0);

    await rerender({ active: true });
    await waitFor(() => host.textContent?.includes("alpha-photo-1000.webp") ?? false, "list");

    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url.searchParams.get("scope")).toBe("draft");
    expect(requests[0]?.url.searchParams.has("q")).toBe(false);
    expect(host.textContent).toContain("beta-photo-2000.webp");
    expect(host.textContent).toContain("512 B");
    expect(host.textContent).toContain("2 KB");

    const item = itemFor(host, "alpha-photo-1000.webp");
    const img = item.querySelector("img");
    expect(img?.getAttribute("src")).toBe(`/api/assets?key=${encodeURIComponent(ASSET_A.key)}`);
    expect(img?.getAttribute("alt")).toBe("alpha-photo-1000.webp");
    expect(img?.getAttribute("loading")).toBe("lazy");
  });

  it("refetches with q after the search input settles (debounced)", async () => {
    const { client, requests } = createAssetFakeClient({
      list: (url) => {
        const q = url.searchParams.get("q")?.toLowerCase();
        const all = [ASSET_A, ASSET_B];
        return jsonOk(q ? all.filter((item) => item.key.toLowerCase().includes(q)) : all);
      },
    });
    const { host } = await mountPanel({ client, active: true, onInsert: () => true });
    await waitFor(
      () => host.textContent?.includes("beta-photo-2000.webp") ?? false,
      "initial list",
    );
    expect(listRequests(requests)).toHaveLength(1);

    await act(async () => {
      typeIntoSearch(host, "alpha");
    });
    await settle(50);
    // The 200ms debounce has not elapsed yet.
    expect(listRequests(requests)).toHaveLength(1);

    await waitFor(
      () => listRequests(requests).some((request) => request.url.searchParams.get("q") === "alpha"),
      "search request",
    );
    await waitFor(() => !host.textContent?.includes("beta-photo-2000.webp"), "filtered list");
    expect(host.textContent).toContain("alpha-photo-1000.webp");
  });

  it("refetches when refreshToken changes while active", async () => {
    const { client, requests } = createAssetFakeClient({
      list: () => jsonOk([ASSET_A]),
    });
    const { host, rerender } = await mountPanel({
      client,
      active: true,
      refreshToken: 0,
      onInsert: () => true,
    });
    await waitFor(
      () => host.textContent?.includes("alpha-photo-1000.webp") ?? false,
      "initial list",
    );
    expect(listRequests(requests)).toHaveLength(1);

    await rerender({ refreshToken: 1 });
    await waitFor(() => listRequests(requests).length === 2, "refresh request");
  });

  it("calls onInsert with the key and shows the code-block notice when it returns false", async () => {
    const { client } = createAssetFakeClient({ list: () => jsonOk([ASSET_A]) });
    const onInsert = vi.fn(() => false);
    const { host, rerender } = await mountPanel({ client, active: true, onInsert });
    await waitFor(() => host.textContent?.includes("alpha-photo-1000.webp") ?? false, "list");

    await act(async () => {
      exactButton(host, "挿入", itemFor(host, "alpha-photo-1000.webp")).click();
    });
    expect(onInsert).toHaveBeenCalledWith(ASSET_A.key);
    expect(host.textContent).toContain("コードブロックやインラインコード内には挿入できません。");

    // A successful insert clears the notice again.
    await rerender({ onInsert: () => true });
    await act(async () => {
      exactButton(host, "挿入", itemFor(host, "alpha-photo-1000.webp")).click();
    });
    expect(host.textContent).not.toContain(
      "コードブロックやインラインコード内には挿入できません。",
    );
  });

  it("lists orphans, then deletes one only after the warning confirmation", async () => {
    let indexed = [ASSET_A, ASSET_B];
    const { client, requests } = createAssetFakeClient({
      list: () => jsonOk(indexed),
      orphans: () => jsonOk(indexed.filter((item) => item.key === ASSET_B.key)),
      deleteAsset: (url) => {
        const key = url.searchParams.get("key") ?? "";
        indexed = indexed.filter((item) => item.key !== key);
        return jsonOk({ deleted: true, key });
      },
    });
    const { host } = await mountPanel({ client, active: true, onInsert: () => true });
    await waitFor(() => host.textContent?.includes("alpha-photo-1000.webp") ?? false, "list");

    await act(async () => {
      exactButton(host, "未使用を確認").click();
    });
    await waitFor(() => host.textContent?.includes("beta-photo-2000.webp") ?? false, "orphans");
    expect(requests.some((request) => request.url.pathname === "/api/assets/orphans")).toBe(true);
    expect(host.textContent).not.toContain("alpha-photo-1000.webp");
    // Deletion is offered only in orphan mode.
    expect(() => exactButton(host, "削除", itemFor(host, "beta-photo-2000.webp"))).not.toThrow();

    await act(async () => {
      exactButton(host, "削除", itemFor(host, "beta-photo-2000.webp")).click();
    });
    expect(host.textContent).toContain(
      "削除すると、履歴から復元した記事で表示できなくなる場合があります。",
    );
    expect(requests.some((request) => request.method === "DELETE")).toBe(false);

    await act(async () => {
      exactButton(host, "削除する", itemFor(host, "beta-photo-2000.webp")).click();
    });
    await waitFor(() => !host.textContent?.includes("beta-photo-2000.webp"), "deleted item");

    const deletion = requests.find((request) => request.method === "DELETE");
    expect(deletion?.url.pathname).toBe("/api/assets");
    expect(deletion?.url.searchParams.get("key")).toBe(ASSET_B.key);
    expect(host.textContent).toContain("削除しました。");

    await act(async () => {
      exactButton(host, "すべて表示").click();
    });
    await waitFor(
      () => host.textContent?.includes("alpha-photo-1000.webp") ?? false,
      "back to list",
    );
    expect(host.textContent).not.toContain("beta-photo-2000.webp");
  });

  it("keeps the asset and names the referencing articles when deletion is refused as in use", async () => {
    const { client } = createAssetFakeClient({
      list: () => jsonOk([ASSET_B]),
      orphans: () => jsonOk([ASSET_B]),
      deleteAsset: () =>
        jsonErr(409, "ASSET_IN_USE", "still referenced", {
          referencedBy: ["blog/using-this.md", "blog/also-uses.md"],
        }),
    });
    const { host } = await mountPanel({ client, active: true, onInsert: () => true });
    await waitFor(() => host.textContent?.includes("beta-photo-2000.webp") ?? false, "list");

    await act(async () => {
      exactButton(host, "未使用を確認").click();
    });
    await settle();
    await act(async () => {
      exactButton(host, "削除", itemFor(host, "beta-photo-2000.webp")).click();
    });
    await act(async () => {
      exactButton(host, "削除する", itemFor(host, "beta-photo-2000.webp")).click();
    });

    await waitFor(
      () => host.textContent?.includes("他の記事で参照されているため削除できません") ?? false,
      "in-use message",
    );
    expect(host.textContent).toContain("blog/using-this.md");
    expect(host.textContent).toContain("blog/also-uses.md");
    expect(host.textContent).toContain("beta-photo-2000.webp");
  });

  it("reports auth expiry when deletion answers 401", async () => {
    const onAuthExpired = vi.fn();
    const { client } = createAssetFakeClient({
      list: () => jsonOk([ASSET_B]),
      orphans: () => jsonOk([ASSET_B]),
      deleteAsset: () => jsonErr(401, "UNAUTHORIZED", "expired"),
    });
    const { host } = await mountPanel({
      client,
      active: true,
      onInsert: () => true,
      onAuthExpired,
    });
    await waitFor(() => host.textContent?.includes("beta-photo-2000.webp") ?? false, "list");

    await act(async () => {
      exactButton(host, "未使用を確認").click();
    });
    await settle();
    await act(async () => {
      exactButton(host, "削除", itemFor(host, "beta-photo-2000.webp")).click();
    });
    await act(async () => {
      exactButton(host, "削除する", itemFor(host, "beta-photo-2000.webp")).click();
    });
    await waitFor(() => onAuthExpired.mock.calls.length === 1, "auth expiry callback");
  });

  it("rebuilds the index, reports the count, and reloads the list", async () => {
    const { client, requests } = createAssetFakeClient({
      list: () => jsonOk([ASSET_A]),
      rebuild: () => jsonOk({ scope: "draft", count: 3, pages: 1 }),
    });
    const { host } = await mountPanel({ client, active: true, onInsert: () => true });
    await waitFor(() => host.textContent?.includes("alpha-photo-1000.webp") ?? false, "list");
    expect(listRequests(requests)).toHaveLength(1);

    await act(async () => {
      exactButton(host, "索引を再構築").click();
    });
    await waitFor(
      () => host.textContent?.includes("索引を再構築しました（3 件）") ?? false,
      "rebuild notice",
    );

    const rebuild = requests.find(
      (request) => request.url.pathname === "/api/assets/index/rebuild",
    );
    expect(rebuild?.method).toBe("POST");
    await waitFor(() => listRequests(requests).length === 2, "list reload after rebuild");
  });

  it("shows the Japanese reason when the rebuild is refused with 503", async () => {
    const { client, requests } = createAssetFakeClient({
      list: () => jsonOk([ASSET_A]),
      rebuild: () =>
        jsonErr(503, "ASSET_STORAGE_UNAVAILABLE", "refused", { reason: "class-a-limit" }),
    });
    const { host } = await mountPanel({ client, active: true, onInsert: () => true });
    await waitFor(() => host.textContent?.includes("alpha-photo-1000.webp") ?? false, "list");

    await act(async () => {
      exactButton(host, "索引を再構築").click();
    });
    await waitFor(
      () => host.textContent?.includes("書き込み回数の無料枠の上限") ?? false,
      "503 rebuild error",
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "索引を再構築できませんでした",
    );
    // A refused rebuild changes nothing on the server, so no reload follows.
    await settle(50);
    expect(listRequests(requests)).toHaveLength(1);
  });

  it("does not resurrect a deleted asset when an in-flight fetch resolves after the deletion", async () => {
    const stale = deferredResponse();
    let orphanCalls = 0;
    const { client, requests } = createAssetFakeClient({
      list: () => jsonOk([ASSET_A, ASSET_B]),
      orphans: () => {
        orphanCalls += 1;
        // The second orphan fetch stays in flight until the test resolves it.
        return orphanCalls === 1 ? jsonOk([ASSET_B]) : stale.promise;
      },
      deleteAsset: (url) => jsonOk({ deleted: true, key: url.searchParams.get("key") ?? "" }),
    });
    const { host } = await mountPanel({ client, active: true, onInsert: () => true });
    await waitFor(() => host.textContent?.includes("alpha-photo-1000.webp") ?? false, "list");

    await act(async () => {
      exactButton(host, "未使用を確認").click();
    });
    await waitFor(() => host.textContent?.includes("beta-photo-2000.webp") ?? false, "orphans");

    // Searching starts a second orphan fetch that has not answered yet.
    await act(async () => {
      typeIntoSearch(host, "beta");
    });
    await waitFor(() => orphanRequests(requests).length === 2, "in-flight orphan fetch");

    await act(async () => {
      exactButton(host, "削除", itemFor(host, "beta-photo-2000.webp")).click();
    });
    await act(async () => {
      exactButton(host, "削除する", itemFor(host, "beta-photo-2000.webp")).click();
    });
    await waitFor(() => host.textContent?.includes("削除しました。") ?? false, "deletion");
    expect(host.textContent).not.toContain("beta-photo-2000.webp");

    // The stale answer still lists the deleted asset; it must be discarded.
    await act(async () => {
      stale.resolve(jsonOk([ASSET_B]));
      await wait(50);
    });

    expect(host.textContent).not.toContain("beta-photo-2000.webp");
    expect(host.textContent).toContain("削除しました。");
    expect(host.textContent).not.toContain("読み込み中…");
    expect(host.textContent).toContain("未使用の画像はありません。");
  });

  it("reloads under the latest mode after a rebuild instead of overwriting with the old mode", async () => {
    const rebuild = deferredResponse();
    const { client, requests } = createAssetFakeClient({
      list: () => jsonOk([ASSET_A]),
      orphans: () => jsonOk([ASSET_B]),
      rebuild: () => rebuild.promise,
    });
    const { host } = await mountPanel({ client, active: true, onInsert: () => true });
    await waitFor(() => host.textContent?.includes("alpha-photo-1000.webp") ?? false, "list");
    expect(listRequests(requests)).toHaveLength(1);

    await act(async () => {
      exactButton(host, "索引を再構築").click();
    });
    await waitFor(
      () => requests.some((request) => request.url.pathname === "/api/assets/index/rebuild"),
      "rebuild request",
    );

    // Switching to orphan mode while the rebuild runs fetches under the new mode.
    await act(async () => {
      exactButton(host, "未使用を確認").click();
    });
    await waitFor(() => host.textContent?.includes("beta-photo-2000.webp") ?? false, "orphans");
    expect(host.textContent).not.toContain("alpha-photo-1000.webp");

    await act(async () => {
      rebuild.resolve(jsonOk({ scope: "draft", count: 5, pages: 1 }));
      await wait(50);
    });
    await waitFor(
      () => host.textContent?.includes("索引を再構築しました（5 件）") ?? false,
      "rebuild notice",
    );
    await waitFor(() => orphanRequests(requests).length === 2, "reload after rebuild");

    // The reload uses the latest (orphan) conditions, never the pre-switch list mode.
    expect(listRequests(requests)).toHaveLength(1);
    expect(host.textContent).toContain("beta-photo-2000.webp");
    expect(host.textContent).not.toContain("alpha-photo-1000.webp");
  });

  it("distinguishes loading from an empty list while the fetch is in flight", async () => {
    const pending = deferredResponse();
    const { client } = createAssetFakeClient({ list: () => pending.promise });
    const { host } = await mountPanel({ client, active: true, onInsert: () => true });
    await settle();

    const loading = host.querySelector('[role="status"]');
    expect(loading?.textContent).toContain("読み込み中…");
    expect(host.textContent).not.toContain("画像はありません。");

    await act(async () => {
      pending.resolve(jsonOk([]));
      await wait(50);
    });
    expect(host.textContent).toContain("画像はありません。");
    expect(host.textContent).not.toContain("読み込み中…");
  });

  it("offers a retry when loading the list fails, and recovers through it", async () => {
    let attempts = 0;
    const { client, requests } = createAssetFakeClient({
      list: () => {
        attempts += 1;
        return attempts === 1
          ? jsonErr(503, "ASSET_STORAGE_UNAVAILABLE", "unavailable")
          : jsonOk([ASSET_A]);
      },
    });
    const { host } = await mountPanel({ client, active: true, onInsert: () => true });
    await waitFor(
      () => host.textContent?.includes("画像の一覧を取得できませんでした") ?? false,
      "list failure",
    );
    expect(host.textContent).not.toContain("画像はありません。");

    await act(async () => {
      exactButton(host, "再試行").click();
    });
    await waitFor(
      () => host.textContent?.includes("alpha-photo-1000.webp") ?? false,
      "list after retry",
    );
    expect(listRequests(requests)).toHaveLength(2);
    expect(host.textContent).not.toContain("画像の一覧を取得できませんでした");
  });

  it("names the search when nothing matches and offers to clear it", async () => {
    const { client } = createAssetFakeClient({
      list: (url) => {
        const q = url.searchParams.get("q")?.toLowerCase();
        const all = [ASSET_A, ASSET_B];
        return jsonOk(q ? all.filter((item) => item.key.toLowerCase().includes(q)) : all);
      },
    });
    const { host } = await mountPanel({ client, active: true, onInsert: () => true });
    await waitFor(
      () => host.textContent?.includes("beta-photo-2000.webp") ?? false,
      "initial list",
    );

    await act(async () => {
      typeIntoSearch(host, "zzz");
    });
    await waitFor(
      () => host.textContent?.includes("「zzz」に一致する画像はありません。") ?? false,
      "no-match message",
    );

    await act(async () => {
      exactButton(host, "検索をクリア").click();
    });
    await waitFor(
      () => host.textContent?.includes("beta-photo-2000.webp") ?? false,
      "list after clearing",
    );
    expect(host.textContent).not.toContain("に一致する画像はありません。");
  });
});

describe("asset panel in the editor (ADR-072 PR 2)", () => {
  it("inserts ![[basename]] into the body from the 画像 tab", async () => {
    const id = "blog/asset-panel-insert.md";
    await clearUnsyncedChange(id);
    const { client, requests } = createAssetFakeClient({
      list: () => jsonOk([ASSET_A]),
      patch: (body) =>
        jsonOk(
          makeDoc({
            id,
            body: String(body.body),
            frontmatterRaw: String(body.frontmatterRaw),
            revision: "rev-2",
          }),
        ),
    });
    const { host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 },
    });
    await settle();
    // The panel stays idle until its tab is selected.
    expect(listRequests(requests)).toHaveLength(0);

    await act(async () => {
      view.dispatch({ selection: { anchor: 9 } });
    });

    const tabRow = host.querySelector('[aria-label="表示する情報"]');
    if (!tabRow) {
      throw new Error("side tab row not found");
    }
    await act(async () => {
      exactButton(host, "画像", tabRow as HTMLElement).click();
    });
    await waitFor(() => host.textContent?.includes("alpha-photo-1000.webp") ?? false, "asset list");
    expect(listRequests(requests)).toHaveLength(1);

    await act(async () => {
      exactButton(host, "挿入", itemFor(host, "alpha-photo-1000.webp")).click();
    });
    await waitFor(
      () => view.state.doc.toString().includes("![[alpha-photo-1000.webp]]"),
      "inserted reference",
    );
    expect(view.state.doc.toString()).toContain("![[alpha-photo-1000.webp]]");
  });
});
