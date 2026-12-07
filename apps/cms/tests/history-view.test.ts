// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import type { ArticleVersion, LifecycleSummary, VersionSummary } from "@cms/api-contract/schemas";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vite-plus/test";
import { fileText, HistoryView } from "@/components/history-view";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import {
  cleanups,
  createFakeClient,
  FAST_TIMINGS,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
  typeAtEnd,
  wait,
} from "./editor-harness";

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
function historyServer() {
  const requests: string[] = [];
  const getImpl = (url: URL) => {
    requests.push(`${url.pathname}?${url.searchParams}`);
    if (url.pathname === "/api/articles/history") return jsonOk(LIFECYCLES);
    if (url.pathname === "/api/articles/history/versions") return jsonOk(VERSIONS);
    if (url.pathname === "/api/articles/version") return jsonOk(VERSION);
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
  const details = host.querySelectorAll("details")[index];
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
    expect(host.querySelector(".cm-editor")?.closest("[hidden]")).not.toBeNull();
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

    await act(async () => button(host, "編集に戻る").click());
    expect(host.querySelector('[role="region"][aria-label="変更履歴"]')).toBeNull();
    expect(host.querySelector(".cm-editor")?.closest("[hidden]")).toBeNull();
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
});

describe("file text compared in the history", () => {
  it("keeps the closing fence on its own line when the YAML lacks a final newline", () => {
    expect(fileText({ frontmatterRaw: "title: x", body: "本文\n" })).toBe(
      "---\ntitle: x\n---\n本文\n",
    );
  });
});

describe("history of an article that no longer exists", () => {
  it("shows a version's whole text, since there is nothing to compare it with", async () => {
    const server = historyServer();
    const { client } = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      undefined,
      undefined,
      server.getImpl,
    );
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    await act(async () => {
      root.render(createElement(HistoryView, { client, articleId: ID, currentText: null }));
    });
    await settle();
    await openLifecycle(host, 1);
    await act(async () => button(host, "CLI").click());
    await settle();

    const shown = [...host.querySelectorAll("pre")].map((pre) => pre.textContent);
    expect(shown).toEqual([`---\n${VERSION.frontmatterRaw}---\n${VERSION.body}`]);
    expect(host.textContent).not.toContain("編集に戻る");
  });
});
