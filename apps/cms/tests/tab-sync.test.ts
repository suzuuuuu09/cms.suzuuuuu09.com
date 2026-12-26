import type { ArticleDocument } from "@cms/api-contract/schemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createTabSync, type TabSyncClient, type TabSyncMessage } from "@/lib/tab-sync";
import { wait, waitFor } from "./test-utils";

const ARTICLE_ID = "blog/tab-sync.md";

const savedDoc: ArticleDocument = {
  id: ARTICLE_ID,
  type: "blog",
  slug: "tab-sync",
  title: "タブ連携",
  tags: [],
  status: "draft",
  hasDraft: true,
  onMain: false,
  revision: "rev-2",
  updatedAt: "2026-12-06T00:00:00.000Z",
  updatedBy: "web",
  body: "保存した本文\n",
  frontmatterRaw: "title: タブ連携\n",
  ref: "draft",
};

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  vi.unstubAllGlobals();
});

function openTab() {
  const received: TabSyncMessage[] = [];
  const tab = createTabSync((message) => received.push(message));
  cleanups.push(() => tab.close());

  return { tab, received };
}

async function waitForMessages(received: TabSyncMessage[], count: number) {
  await waitFor(() => received.length >= count, `${count} message(s) from another tab`, {
    tick: () => wait(5),
  });
}

describe("tabs that have the same article open", () => {
  it.each<[string, (tab: TabSyncClient) => void, Record<string, unknown>]>([
    ["it opened the article", (tab) => tab.postOpened(ARTICLE_ID), { type: "opened" }],
    [
      "it holds unsynced text",
      (tab) => tab.postPresence(ARTICLE_ID, true),
      { type: "presence", hasUnsynced: true },
    ],
    [
      "it holds no unsynced text",
      (tab) => tab.postPresence(ARTICLE_ID, false),
      { type: "presence", hasUnsynced: false },
    ],
    ["it was typed into", (tab) => tab.postLocalEdit(ARTICLE_ID), { type: "local-edit" }],
    ["it saved the article", (tab) => tab.postSynced(savedDoc), { type: "synced", doc: savedDoc }],
    ["it dropped its edits", (tab) => tab.postCleared(ARTICLE_ID), { type: "cleared" }],
    ["it closed the article", (tab) => tab.postClosed(ARTICLE_ID), { type: "closed" }],
  ])("hear from a tab that %s", async (_name, post, expected) => {
    const { tab } = openTab();
    const { received } = openTab();

    post(tab);
    await waitForMessages(received, 1);

    expect(received).toEqual([{ tabId: tab.tabId, articleId: ARTICLE_ID, ...expected }]);
  });

  it("ignore malformed messages and messages carrying their own id", async () => {
    const { tab, received } = openTab();
    const channel = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => channel.close());
    const fromOtherTab = { type: "local-edit", tabId: "other-tab", articleId: ARTICLE_ID };

    channel.postMessage(null);
    channel.postMessage("local-edit");
    channel.postMessage({ type: "local-edit", tabId: tab.tabId, articleId: ARTICLE_ID });
    channel.postMessage(fromOtherTab);
    await waitForMessages(received, 1);

    expect(received).toEqual([fromOtherTab]);
  });

  it("stop hearing from the others once closed", async () => {
    const closed = openTab();
    const open = openTab();
    const sender = openTab();
    closed.tab.close();

    sender.tab.postSynced(savedDoc);
    await waitForMessages(open.received, 1);

    expect(closed.received).toEqual([]);
  });

  it.each([
    ["crypto.randomUUID", {}],
    ["crypto", undefined],
  ])("still tell each other apart without %s", async (_name, crypto) => {
    vi.stubGlobal("crypto", crypto);
    const first = openTab();
    const second = openTab();

    first.tab.postLocalEdit(ARTICLE_ID);
    second.tab.postLocalEdit(ARTICLE_ID);
    await waitForMessages(first.received, 1);
    await waitForMessages(second.received, 1);

    expect(first.received[0]?.tabId).toBe(second.tab.tabId);
    expect(second.received[0]?.tabId).toBe(first.tab.tabId);
  });
});

it("opens and closes an article in a browser without BroadcastChannel", () => {
  vi.stubGlobal("BroadcastChannel", undefined);
  const { tab, received } = openTab();

  tab.postOpened(ARTICLE_ID);
  tab.postPresence(ARTICLE_ID, true);
  tab.postLocalEdit(ARTICLE_ID);
  tab.postSynced(savedDoc);
  tab.postCleared(ARTICLE_ID);
  tab.postClosed(ARTICLE_ID);

  expect(received).toEqual([]);
});
