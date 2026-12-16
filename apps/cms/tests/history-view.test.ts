// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import type { ArticleVersion, LifecycleSummary, VersionSummary } from "@cms/api-contract/schemas";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { fileText } from "@/components/history-view";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import EditPage from "@/pages/edit";
import {
  alertText,
  cleanups,
  createFakeClient,
  FAST_TIMINGS,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
  typeAtEnd,
} from "./editor-harness";
import { wait } from "./test-utils";

const ID = "blog/history.md";
const COMMIT = "a".repeat(40);
const RESTORED = "b".repeat(40);

const LIFECYCLES: LifecycleSummary[] = [
  {
    lifecycleId: "20261207T090000Z-abc123",
    state: "editing",
    startedAt: "2026-12-07T09:00:00.000Z",
  },
  {
    lifecycleId: "20261201T090000Z-def456",
    state: "discarded",
    startedAt: "2026-12-01T09:00:00.000Z",
  },
];
const VERSIONS: VersionSummary[] = [
  {
    commit: COMMIT,
    committedDate: "2026-12-07T09:05:00.000Z",
    actor: "cli",
    restoredFrom: RESTORED,
  },
];
const VERSION: ArticleVersion = {
  id: ID,
  ...VERSIONS[0]!,
  frontmatterRaw: "title: Autosync Title\nslug: autosync\n",
  body: "# 見出し\n\n古い本文\n",
};

/** Serves the history endpoints and records which ones were asked for. */
function historyServer(
  options: {
    version?: ArticleVersion;
    versions?: VersionSummary[];
    versionByCommit?: Record<string, ArticleVersion>;
    assets?: () => Response | Promise<Response>;
  } = {},
) {
  const requests: string[] = [];
  const getImpl = (url: URL) => {
    requests.push(`${url.pathname}?${url.searchParams}`);
    if (url.pathname === "/api/articles/history") return jsonOk(LIFECYCLES);
    if (url.pathname === "/api/articles/history/versions")
      return jsonOk(options.versions ?? VERSIONS);
    if (url.pathname === "/api/articles/version") {
      const commit = url.searchParams.get("commit") ?? "";
      return jsonOk(options.versionByCommit?.[commit] ?? options.version ?? VERSION);
    }
    if (url.pathname === "/api/assets/list") return options.assets ? options.assets() : jsonOk([]);
    return jsonErr(404, "NOT_FOUND", "unexpected");
  };
  return { requests, getImpl };
}

function button(host: HTMLElement, label: string) {
  const found = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(label));
  if (!found) {
    throw new Error(`no button ${label}`);
  }
  return found;
}

async function settle() {
  await act(() => wait(30));
}

async function openLifecycle(host: HTMLElement, index: number) {
  // Scoped to the history region: the editor header's その他 menu is also a
  // <details> and now comes first in the document.
  const region = host.querySelector('[aria-label="変更履歴"]');
  const details = region?.querySelectorAll("details")[index];
  await act(async () => {
    if (details) {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    }
  });
  await settle();
}

describe("history view in the editor", () => {
  it("compares a chosen version with what the editor shows now, unsynced edits included", async () => {
    await clearUnsyncedChange(ID);
    const server = historyServer();
    const { client } = createFakeClient(
      async () => expect.unreachable("no save while the history is open"),
      undefined,
      undefined,
      undefined,
      server.getImpl,
    );
    const { view, host } = await mountEditor({
      articleId: ID,
      articleType: "blog",
      remote: makeDoc({ id: ID }),
      hasDraft: true,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 },
    });
    await typeAtEnd(view, "追記");

    await act(async () => button(host, "変更履歴").click());
    await settle();

    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    expect(region?.textContent).toContain("編集中");
    expect(region?.textContent).toContain("破棄済み");
    // The history sits in the side pane, so the body stays on screen (ADR-100).
    expect(region?.closest('[aria-label="記事情報"]')).not.toBeNull();
    expect(host.querySelector(".cm-editor")?.closest("[hidden]")).toBeNull();
    // Versions are fetched per lifecycle, only once it is opened.
    expect(server.requests.some((r) => r.includes("/versions"))).toBe(false);

    await openLifecycle(host, 0);
    expect(server.requests).toContain(
      `/api/articles/history/versions?id=${encodeURIComponent(ID)}`,
    );
    expect(region?.textContent).toContain("CLI");
    expect(region?.textContent).toContain(`復元 ${RESTORED.slice(0, 7)}`);

    await act(async () => button(host, "CLI").click());
    await settle();

    expect(server.requests).toContain(
      `/api/articles/version?id=${encodeURIComponent(ID)}&commit=${COMMIT}`,
    );
    const sides = [...host.querySelectorAll("pre")].map((pre) => pre.textContent);
    expect(sides).toEqual(["古い本文\n", "本文\n追記"]);

    // The editor can be typed into beside the history, so the diff follows.
    await typeAtEnd(view, "さらに");
    expect([...host.querySelectorAll("pre")].map((pre) => pre.textContent)).toEqual([
      "古い本文\n",
      "本文\n追記さらに",
    ]);
  });

  it("asks for a discarded lifecycle's versions by its ID", async () => {
    await clearUnsyncedChange(ID);
    const server = historyServer();
    const { client } = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      undefined,
      undefined,
      server.getImpl,
    );
    const { host } = await mountEditor({
      articleId: ID,
      articleType: "blog",
      remote: makeDoc({ id: ID }),
      hasDraft: true,
      client,
    });

    await act(async () => button(host, "変更履歴").click());
    await settle();
    await openLifecycle(host, 1);

    expect(server.requests).toContain(
      `/api/articles/history/versions?id=${encodeURIComponent(ID)}&lifecycle=20261201T090000Z-def456`,
    );
  });

  it("refetches the lifecycles when the reload button is pressed", async () => {
    await clearUnsyncedChange(ID);
    const server = historyServer();
    let historyCalls = 0;
    const getImpl = (url: URL) => {
      if (url.pathname === "/api/articles/history" && ++historyCalls === 1) {
        return jsonErr(503, "UPSTREAM_UNAVAILABLE", "GitHub is not available right now.");
      }
      return server.getImpl(url);
    };
    const { client } = createFakeClient(
      async () => expect.unreachable("no save while the history is open"),
      undefined,
      undefined,
      undefined,
      getImpl,
    );
    const { host } = await mountEditor({
      articleId: ID,
      articleType: "blog",
      remote: makeDoc({ id: ID }),
      hasDraft: true,
      client,
    });

    await act(async () => button(host, "変更履歴").click());
    await settle();

    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    expect(region?.textContent).toContain("変更履歴を取得できませんでした。");
    expect(region?.textContent).toContain("サーバーに一時的に接続できませんでした。");
    const codeSpan = [...(region?.querySelectorAll("span") ?? [])].find(
      (el) => el.textContent?.trim() === "（UPSTREAM_UNAVAILABLE）",
    );
    expect(codeSpan?.className).toContain("text-xs");
    expect(codeSpan?.className).toContain("text-muted-foreground");

    await act(async () => button(host, "再試行").click());
    await settle();

    expect(historyCalls).toBe(2);
    expect(region?.textContent).toContain("編集中");
    expect(region?.textContent).not.toContain("取得できませんでした");
  });

  it("refetches a version when its reload button is pressed", async () => {
    await clearUnsyncedChange(ID);
    const server = historyServer();
    let versionCalls = 0;
    const getImpl = (url: URL) => {
      if (url.pathname === "/api/articles/version" && ++versionCalls === 1) {
        return jsonErr(503, "UPSTREAM_UNAVAILABLE", "GitHub is not available right now.");
      }
      return server.getImpl(url);
    };
    const { client } = createFakeClient(
      async () => expect.unreachable("no save while the history is open"),
      undefined,
      undefined,
      undefined,
      getImpl,
    );
    const { host } = await mountEditor({
      articleId: ID,
      articleType: "blog",
      remote: makeDoc({ id: ID }),
      hasDraft: true,
      client,
    });

    await act(async () => button(host, "変更履歴").click());
    await settle();
    await openLifecycle(host, 0);
    await act(async () => button(host, "CLI").click());
    await settle();

    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    expect(region?.textContent).toContain("版を取得できませんでした。");

    await act(async () => button(host, "再試行").click());
    await settle();

    expect(versionCalls).toBe(2);
    expect(region?.textContent).toContain("の版");
    expect(region?.textContent).not.toContain("取得できませんでした");
  });
});

describe("restoring a version from the editor", () => {
  const SLOW_REMOTE = { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 };

  async function mountWithVersion(
    impl: {
      patch?: (body: Record<string, unknown>) => Response;
      getItem?: () => Response;
      restore?: () => Response | Promise<Response>;
      version?: ArticleVersion;
      versions?: VersionSummary[];
      versionByCommit?: Record<string, ArticleVersion>;
      assets?: () => Response | Promise<Response>;
    },
    typed = "",
  ) {
    await clearUnsyncedChange(ID);
    const server = historyServer({
      version: impl.version,
      versions: impl.versions,
      versionByCommit: impl.versionByCommit,
      assets: impl.assets,
    });
    const fake = createFakeClient(
      impl.patch ?? (() => expect.unreachable("nothing to save")),
      undefined,
      impl.getItem,
      undefined,
      server.getImpl,
      impl.restore ?? (() => expect.unreachable("no restore expected")),
    );
    const props = {
      articleId: ID,
      articleType: "blog" as const,
      remote: makeDoc({ id: ID }),
      hasDraft: true,
      client: fake.client,
      syncTimings: SLOW_REMOTE,
    };
    const mounted = await mountEditor(props);
    if (typed) {
      await typeAtEnd(mounted.view, typed);
    }
    await act(async () => button(mounted.host, "変更履歴").click());
    await settle();
    await openLifecycle(mounted.host, 0);
    await act(async () => button(mounted.host, "CLI").click());
    await settle();
    return { ...fake, ...mounted, props, server };
  }

  async function clickRestore(host: HTMLElement) {
    await act(async () => {
      button(host, "この版を復元").click();
      await wait(50);
    });
  }

  it("saves unsynced edits first, then returns to the editor with the restored text", async () => {
    const { host, view, patchCalls, restoreCalls } = await mountWithVersion(
      {
        patch: (input) => jsonOk(makeDoc({ id: ID, body: String(input.body), revision: "rev-2" })),
        restore: () => jsonOk(makeDoc({ id: ID, body: VERSION.body, revision: "rev-3" })),
      },
      "追記",
    );

    await clickRestore(host);

    expect(patchCalls.map((call) => call.body)).toEqual(["# 見出し\n\n本文\n追記"]);
    expect(restoreCalls).toEqual([{ id: ID, revision: "rev-2", commit: COMMIT }]);
    expect(view.state.doc.toString()).toBe(VERSION.body);
    // The history starts over, since the restore added a version to it.
    expect(host.querySelectorAll("pre")).toHaveLength(0);
    expect(view.hasFocus).toBe(true);
    expect(host.textContent).toContain("GitHub と一致");
  });

  it("does not restore when the unsynced edits cannot reach GitHub", async () => {
    const { host, view, restoreCalls } = await mountWithVersion(
      { patch: () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "down") },
      "まだ要る",
    );

    await clickRestore(host);

    expect(restoreCalls).toHaveLength(0);
    expect(alertText(host)).toContain("復元を中止しました");
    expect(view.state.doc.toString()).toContain("まだ要る");
  });

  it("shows the new difference instead of restoring when another device saved in between", async () => {
    const { host, view } = await mountWithVersion({
      getItem: () => jsonOk(makeDoc({ id: ID, body: "# 見出し\n\n別端末\n", revision: "rev-9" })),
      restore: () => jsonErr(409, "REVISION_CONFLICT", "moved"),
    });

    await clickRestore(host);

    expect(alertText(host)).toContain("もう一度復元してください");
    const sides = [...host.querySelectorAll("pre")].map((pre) => pre.textContent);
    expect(sides).toEqual(["古い本文\n", "別端末\n"]);
    expect(view.state.doc.toString()).toContain("別端末");
  });

  it("asks again when syncing changed the text behind the open history", async () => {
    const { host, restoreCalls, rerender, props } = await mountWithVersion({});
    await rerender({
      ...props,
      remote: makeDoc({ id: ID, body: "# 見出し\n\n同期済み\n", revision: "rev-5" }),
    });

    await clickRestore(host);

    expect(restoreCalls).toHaveLength(0);
    expect(alertText(host)).toContain("もう一度復元してください");
    expect([...host.querySelectorAll("pre")].map((pre) => pre.textContent)).toContain("同期済み\n");
  });

  it("follows a conflict resolved in this tab in the open history's 現在 (ADR-100)", async () => {
    const { host, rerender, props } = await mountWithVersion({}, "追記");
    expect([...host.querySelectorAll("pre")].map((pre) => pre.textContent).join()).toContain(
      "追記",
    );

    await rerender({
      ...props,
      remote: makeDoc({ id: ID, body: "# 見出し\n\n本文\n別端末\n", revision: "rev-2" }),
    });
    await settle();
    const resolver = host.querySelector<HTMLElement>('[aria-label="競合の解決"]');
    expect(resolver).not.toBeNull();
    await act(async () => button(resolver!, "リモートを採用").click());
    await act(async () => button(resolver!, "解決して保存").click());
    await settle();

    const sides = [...host.querySelectorAll("pre")].map((pre) => pre.textContent).join();
    expect(sides).toContain("別端末");
    expect(sides).not.toContain("追記");
  });

  it("keeps a newer text that syncing brought while the restore was answering", async () => {
    let answer!: (res: Response) => void;
    const { host, view, rerender, props } = await mountWithVersion({
      restore: () => new Promise<Response>((resolve) => (answer = resolve)),
    });
    await clickRestore(host);

    await rerender({
      ...props,
      remote: makeDoc({ id: ID, body: "さらに新しい\n", revision: "rev-4" }),
    });
    await act(async () => {
      answer(jsonOk(makeDoc({ id: ID, body: VERSION.body, revision: "rev-3" })));
      await wait(30);
    });

    expect(view.state.doc.toString()).toBe("さらに新しい\n");
  });

  it("offers no restore of a version that is already the current text", async () => {
    const { host, rerender, props } = await mountWithVersion({});
    expect(button(host, "この版を復元").disabled).toBe(false);

    await rerender({
      ...props,
      remote: makeDoc({ id: ID, body: VERSION.body, revision: "rev-5" }),
    });
    await clickRestore(host);

    expect(button(host, "この版を復元").disabled).toBe(true);
  });

  it("names the field when the version cannot be a draft of the published article", async () => {
    const { host, restoreCalls, rerender, props } = await mountWithVersion({});
    await rerender({
      ...props,
      remote: makeDoc({
        id: ID,
        frontmatterRaw: `${VERSION.frontmatterRaw}publishedOnce: true\n`,
        revision: "rev-5",
      }),
    });

    await clickRestore(host);
    await clickRestore(host);

    expect(restoreCalls).toHaveLength(0);
    expect(alertText(host)).toContain("publishedOnce");
  });

  it("warns about a draft image the shown version references but the index no longer has", async () => {
    const { host, server } = await mountWithVersion({
      version: { ...VERSION, body: "![[a-1700000000000.webp]]\n" },
      assets: () => jsonOk([]),
    });
    await settle();

    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    const status = region?.querySelector('[role="status"]');
    expect(status?.querySelector("p")?.textContent).toBe(
      "この版が使う非公開の画像のうち 1 枚が下書きの画像一覧に見つかりません（未使用として削除された可能性があります）。復元すると画像が表示されないことがあります。",
    );
    expect(
      [...(status?.querySelectorAll("li") ?? [])].some(
        (item) => item.textContent === "a-1700000000000.webp",
      ),
    ).toBe(true);
    expect(server.requests.filter((request) => request.startsWith("/api/assets/list"))).toEqual([
      "/api/assets/list?scope=draft",
    ]);
    expect(button(host, "この版を復元").disabled).toBe(false);
  });

  it("warns about a draft video the shown version references but the index no longer has (ADR-080)", async () => {
    const { host, server } = await mountWithVersion({
      version: { ...VERSION, body: "![[a-1700000000000.mp4]]\n" },
      assets: () => jsonOk([]),
    });
    await settle();

    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    const status = region?.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    expect(
      [...(status?.querySelectorAll("li") ?? [])].some(
        (item) => item.textContent === "a-1700000000000.mp4",
      ),
    ).toBe(true);
    expect(server.requests.filter((request) => request.startsWith("/api/assets/list"))).toEqual([
      "/api/assets/list?scope=draft",
    ]);
  });

  it("shows no warning when the referenced draft image is still in the index", async () => {
    const { host } = await mountWithVersion({
      version: { ...VERSION, body: "![[a-1700000000000.webp]]\n" },
      assets: () =>
        jsonOk([
          {
            key: "assets/a-1700000000000.webp",
            scope: "draft",
            size: 123,
            contentType: "image/webp",
            uploadedAt: 1700000000000,
          },
        ]),
    });
    await settle();

    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    expect(region?.querySelector('[role="status"]')).toBeNull();
    expect(region?.textContent).not.toContain("見つかりません");
  });

  it("does not ask for the draft index when the version references only a public image", async () => {
    const { host, server } = await mountWithVersion({
      version: { ...VERSION, body: "![[Pasted image.png]]\n" },
      assets: () => jsonOk([]),
    });
    await settle();

    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    expect(server.requests.some((request) => request.startsWith("/api/assets/list"))).toBe(false);
    expect(region?.querySelector('[role="status"]')).toBeNull();
  });

  it("shows no warning when the draft index cannot be read", async () => {
    const { host } = await mountWithVersion({
      version: { ...VERSION, body: "![[a-1700000000000.webp]]\n" },
      assets: () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"),
    });
    await settle();

    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    expect(region?.querySelector('[role="status"]')).toBeNull();
    expect(button(host, "この版を復元").disabled).toBe(false);
  });

  it("keeps restore disabled while the draft index is being checked, then enables it", async () => {
    let answer!: (res: Response) => void;
    const { host } = await mountWithVersion({
      version: { ...VERSION, body: "![[a-1700000000000.webp]]\n" },
      assets: () => new Promise<Response>((resolve) => (answer = resolve)),
    });

    expect(button(host, "この版を復元").disabled).toBe(true);

    await act(async () => {
      answer(jsonOk([]));
      await wait(30);
    });

    expect(button(host, "この版を復元").disabled).toBe(false);
    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    expect(region?.querySelector('[role="status"]')?.querySelector("p")?.textContent).toContain(
      "下書きの画像一覧に見つかりません",
    );
  });

  it("enables restore again when the delayed draft index read fails", async () => {
    let answer!: (res: Response) => void;
    const { host } = await mountWithVersion({
      version: { ...VERSION, body: "![[a-1700000000000.webp]]\n" },
      assets: () => new Promise<Response>((resolve) => (answer = resolve)),
    });

    expect(button(host, "この版を復元").disabled).toBe(true);

    await act(async () => {
      answer(jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"));
      await wait(30);
    });

    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    expect(region?.querySelector('[role="status"]')).toBeNull();
    expect(button(host, "この版を復元").disabled).toBe(false);
  });

  it("does not show the previous version's missing-image warning on the next version", async () => {
    const commitB = "c".repeat(40);
    const versionA: ArticleVersion = { ...VERSION, body: "![[a-1700000000000.webp]]\n" };
    const versionB: ArticleVersion = {
      ...VERSION,
      commit: commitB,
      committedDate: "2026-12-07T09:10:00.000Z",
      restoredFrom: null,
      body: "別の本文\n",
    };
    let answerA!: (res: Response) => void;
    let assetsCalls = 0;
    const { host } = await mountWithVersion({
      versions: [
        VERSIONS[0]!,
        {
          commit: commitB,
          committedDate: versionB.committedDate,
          actor: "cli",
          restoredFrom: null,
        },
      ],
      versionByCommit: { [COMMIT]: versionA, [commitB]: versionB },
      assets: () => {
        assetsCalls += 1;
        return assetsCalls === 1
          ? new Promise<Response>((resolve) => (answerA = resolve))
          : jsonOk([]);
      },
    });

    // Version A is shown while its index check is still pending.
    expect(button(host, "この版を復元").disabled).toBe(true);

    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    const versionButtons = [
      ...(region?.querySelectorAll<HTMLButtonElement>("details li button") ?? []),
    ];
    expect(versionButtons).toHaveLength(2);
    await act(async () => versionButtons[1]!.click());
    await settle();

    // Version B references no draft image, so it does not wait for A's check.
    expect(button(host, "この版を復元").disabled).toBe(false);
    expect(region?.querySelector('[role="status"]')).toBeNull();
    expect(region?.textContent).toContain("別の本文");

    await act(async () => {
      answerA(jsonOk([]));
      await wait(30);
    });

    expect(region?.querySelector('[role="status"]')).toBeNull();
    expect(region?.textContent).not.toContain("下書きの画像一覧に見つかりません");
    expect(region?.textContent).toContain("別の本文");
    expect(button(host, "この版を復元").disabled).toBe(false);
  });
});

describe("choosing a version in the history", () => {
  it("shows seconds, scrolls to the detail, and puts restore after the diff", async () => {
    const scrollIntoView = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      await clearUnsyncedChange(ID);
      const server = historyServer();
      const { client } = createFakeClient(
        async () => expect.unreachable("nothing to save"),
        undefined,
        undefined,
        undefined,
        server.getImpl,
      );
      const { host } = await mountEditor({
        articleId: ID,
        articleType: "blog",
        remote: makeDoc({ id: ID }),
        hasDraft: true,
        client,
      });
      await act(async () => button(host, "変更履歴").click());
      await settle();
      await openLifecycle(host, 0);
      await act(async () => button(host, "CLI").click());
      await settle();

      // The chosen version uses the shared selected-row look (ADR-089).
      const versionButton = button(host, "CLI");
      expect(versionButton.getAttribute("aria-pressed")).toBe("true");
      expect(versionButton.className).toContain("border-l-primary");
      expect(versionButton.className).toContain("bg-accent");
      expect(versionButton.className).not.toContain("font-bold");
      expect(versionButton.className).not.toContain("underline");

      const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
      // Seconds keep same-minute autosaves distinguishable.
      expect(region?.textContent).toMatch(/\d{1,2}:\d{2}:\d{2}/);
      expect(scrollIntoView).toHaveBeenCalled();

      const detailPre = [...host.querySelectorAll("pre")].find((pre) =>
        pre.textContent?.includes("古い本文"),
      );
      const restoreButton = button(host, "この版を復元");
      expect(detailPre).toBeDefined();
      expect(
        detailPre!.compareDocumentPosition(restoreButton) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    } finally {
      if (original) {
        HTMLElement.prototype.scrollIntoView = original;
      } else {
        delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
    }
  });

  it("puts restore in the sticky bottom bar only while a version is chosen (ADR-089)", async () => {
    await clearUnsyncedChange(ID);
    const server = historyServer();
    const { client } = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      undefined,
      undefined,
      server.getImpl,
    );
    const { host } = await mountEditor({
      articleId: ID,
      articleType: "blog",
      remote: makeDoc({ id: ID }),
      hasDraft: true,
      client,
    });
    await act(async () => button(host, "変更履歴").click());
    await settle();
    await openLifecycle(host, 0);

    const findRestore = () =>
      [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("この版を復元"));
    expect(findRestore()).toBeUndefined();

    await act(async () => button(host, "CLI").click());
    await settle();

    const restoreButton = findRestore();
    expect(restoreButton).toBeTruthy();
    const bar = restoreButton?.parentElement;
    expect(bar?.className).toContain("sticky");
    expect(bar?.className).toContain("bottom-0");
  });
});

describe("file text compared in the history", () => {
  it("keeps the closing fence on its own line when the YAML lacks a final newline", () => {
    expect(fileText({ frontmatterRaw: "title: x", body: "本文\n" })).toBe(
      "---\ntitle: x\n---\n本文\n",
    );
  });
});

describe("history of an article that no longer exists", () => {
  it("shows a version's whole text and restores it only while the ID is still free", async () => {
    await clearUnsyncedChange(ID);
    const server = historyServer();
    const { client, restoreCalls } = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      () => jsonErr(404, "NOT_FOUND", "gone"),
      undefined,
      server.getImpl,
      () => jsonErr(409, "REVISION_CONFLICT", "recreated"),
    );
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(async () => {
      await act(async () => root.unmount());
      host.remove();
    });

    await act(async () => {
      root.render(
        createElement(EditPage, { client, initialArticleId: ID, pollIntervalMs: 60_000 }),
      );
    });
    await settle();
    await settle();
    await openLifecycle(host, 1);
    await act(async () => button(host, "CLI").click());
    await settle();

    const shown = [...host.querySelectorAll("pre")].map((pre) => pre.textContent);
    expect(shown).toEqual([`---\n${VERSION.frontmatterRaw}---\n${VERSION.body}`]);
    expect(host.textContent).not.toContain("編集に戻る");

    await act(async () => button(host, "この版を復元").click());
    await settle();

    expect(restoreCalls).toEqual([{ id: ID, revision: null, commit: COMMIT }]);
    expect(alertText(host)).toContain("同じ記事IDの記事がすでにあります");
  });
});

describe("reloading after a failed read (ADR-086 review)", () => {
  async function mountPage(client: ReturnType<typeof createFakeClient>["client"]) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(async () => {
      await act(async () => root.unmount());
      host.remove();
    });
    await act(async () => {
      root.render(
        createElement(EditPage, { client, initialArticleId: ID, pollIntervalMs: 60_000 }),
      );
    });
    await settle();
    await settle();
    return host;
  }

  // Several reload buttons can be on screen at once (the list has one too);
  // pick the one beside the alert being retried.
  function reloadButtonNear(host: HTMLElement, alertText: string) {
    const alert = [...host.querySelectorAll('[role="alert"]')].find((el) =>
      el.textContent?.includes(alertText),
    );
    const buttonEl = [...(alert?.parentElement?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent?.includes("再試行") || b.textContent?.includes("再読み込み"),
    );
    if (!buttonEl) {
      throw new Error(`reload button near "${alertText}" not found`);
    }
    return buttonEl;
  }

  it("refetches the article when its reload button is pressed after a coded failure", async () => {
    await clearUnsyncedChange(ID);
    let itemCalls = 0;
    const { client } = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      () => {
        itemCalls += 1;
        return itemCalls === 1
          ? jsonErr(503, "UPSTREAM_UNAVAILABLE", "GitHub is not available right now.")
          : jsonOk(makeDoc({ id: ID }));
      },
      undefined,
      () => jsonErr(404, "NOT_FOUND", "unexpected"),
    );
    const host = await mountPage(client);

    expect(alertText(host)).toContain("サーバーに一時的に接続できませんでした。");
    expect(alertText(host)).not.toContain("GitHub is not available right now.");
    const codeSpan = [...host.querySelectorAll("span")].find(
      (el) => el.textContent?.trim() === "（UPSTREAM_UNAVAILABLE）",
    );
    expect(codeSpan?.className).toContain("text-xs");
    expect(codeSpan?.className).toContain("text-muted-foreground");

    await act(async () =>
      reloadButtonNear(host, "サーバーに一時的に接続できませんでした。").click(),
    );
    await settle();
    await settle();
    await settle();

    expect(itemCalls).toBe(2);
    expect(host.querySelector(".cm-editor")).not.toBeNull();
  });

  it("refetches the backlinks when the reload button is pressed", async () => {
    await clearUnsyncedChange(ID);
    let backlinkCalls = 0;
    const { client, backlinksCalls } = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      (id) => jsonOk(makeDoc({ id })),
      undefined,
      () => jsonErr(404, "NOT_FOUND", "unexpected"),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => {
        // The mounting fetch and the tab-open fetch both fail; only the
        // panel's own reload button (the third call) succeeds.
        backlinkCalls += 1;
        return backlinkCalls <= 2
          ? jsonErr(503, "UPSTREAM_UNAVAILABLE", "GitHub is not available right now.")
          : jsonOk([makeDoc({ id: "blog/linked.md", title: "リンク先の記事" })]);
      },
    );
    const host = await mountPage(client);
    await settle();

    await act(async () => button(host, "バックリンク").click());
    await settle();

    expect(alertText(host)).toContain("バックリンクを取得できませんでした。");

    await act(async () => reloadButtonNear(host, "バックリンクを取得できませんでした。").click());
    await settle();

    expect(backlinksCalls).toEqual([ID, ID, ID]);
    expect(host.textContent).toContain("リンク先の記事");
    expect(alertText(host)).not.toContain("バックリンクを取得できませんでした。");
  });
});
