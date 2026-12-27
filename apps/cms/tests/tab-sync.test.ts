import type { ArticleDocument } from "@cms/api-contract/schemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createTabSync, type TabSyncClient, type TabSyncMessage } from "@/lib/tab-sync";
import { waitFor } from "./test-utils";

const ARTICLE_ID = "blog/shared.md";
const CHANNEL = "cms-article-sync";

const openTabs: TabSyncClient[] = [];

afterEach(() => {
  for (const tab of openTabs.splice(0)) {
    tab.close();
  }
  vi.unstubAllGlobals();
});

function openTab() {
  const received: TabSyncMessage[] = [];
  const client = createTabSync((message) => received.push(message));
  openTabs.push(client);

  return { client, received };
}

function receivedCount(received: TabSyncMessage[], count: number) {
  return waitFor(() => received.length >= count, `receiving ${count} messages`, {
    tick: () => new Promise((resolve) => setTimeout(resolve, 5)),
  });
}

const savedDoc: ArticleDocument = {
  id: ARTICLE_ID,
  type: "blog",
  slug: "shared",
  title: "Shared",
  tags: [],
  status: "draft",
  hasDraft: true,
  onMain: false,
  revision: "rev-2",
  updatedAt: "2026-12-06T00:00:00.000Z",
  updatedBy: "web",
  body: "保存した本文\n",
  frontmatterRaw: "title: Shared\n",
  ref: "draft",
};

describe("tab sync", () => {
  it("tells the other tab what happened, to which article, and in which tab, in order", async () => {
    const sender = openTab();
    const other = openTab();
    const { tabId } = sender.client;

    sender.client.postOpened(ARTICLE_ID);
    sender.client.postPresence(ARTICLE_ID, true);
    sender.client.postPresence(ARTICLE_ID, false);
    sender.client.postLocalEdit(ARTICLE_ID);
    sender.client.postSynced(savedDoc);
    sender.client.postCleared(ARTICLE_ID);
    sender.client.postClosed(ARTICLE_ID);
    await receivedCount(other.received, 7);

    expect(other.received).toEqual([
      { type: "opened", tabId, articleId: ARTICLE_ID },
      { type: "presence", tabId, articleId: ARTICLE_ID, hasUnsynced: true },
      { type: "presence", tabId, articleId: ARTICLE_ID, hasUnsynced: false },
      { type: "local-edit", tabId, articleId: ARTICLE_ID },
      { type: "synced", tabId, articleId: ARTICLE_ID, doc: savedDoc },
      { type: "cleared", tabId, articleId: ARTICLE_ID },
      { type: "closed", tabId, articleId: ARTICLE_ID },
    ]);
    expect(sender.received).toEqual([]);
  });

  it("ignores its own tab id and anything that is not a message object", async () => {
    const tab = openTab();
    const raw = new BroadcastChannel(CHANNEL);

    try {
      raw.postMessage(null);
      raw.postMessage("opened");
      raw.postMessage({ type: "local-edit", tabId: tab.client.tabId, articleId: ARTICLE_ID });
      raw.postMessage({ type: "opened", tabId: "another-tab", articleId: ARTICLE_ID });
      await receivedCount(tab.received, 1);
    } finally {
      raw.close();
    }

    expect(tab.received).toEqual([{ type: "opened", tabId: "another-tab", articleId: ARTICLE_ID }]);
  });

  it("hears nothing after closing, and may still post without throwing", async () => {
    const closed = openTab();
    const other = openTab();
    const sender = openTab();
    closed.client.close();

    sender.client.postOpened(ARTICLE_ID);
    await receivedCount(other.received, 1);

    expect(closed.received).toEqual([]);
    expect(() => closed.client.postClosed(ARTICLE_ID)).not.toThrow();
  });

  it("gives each tab its own id, also where crypto.randomUUID is unavailable", () => {
    expect(openTab().client.tabId).not.toBe(openTab().client.tabId);

    for (const crypto of [undefined, {}]) {
      vi.stubGlobal("crypto", crypto);
      const first = openTab().client.tabId;
      const second = openTab().client.tabId;

      expect(first).toMatch(/^tab-[0-9a-z]+$/);
      expect(second).not.toBe(first);
    }
  });

  it("keeps the editor usable where BroadcastChannel is unavailable", () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const { client, received } = openTab();

    client.postOpened(ARTICLE_ID);
    client.postPresence(ARTICLE_ID, true);
    client.postLocalEdit(ARTICLE_ID);
    client.postSynced(savedDoc);
    client.postCleared(ARTICLE_ID);
    client.postClosed(ARTICLE_ID);

    expect(client.tabId).not.toBe("");
    expect(received).toEqual([]);
  });
});
