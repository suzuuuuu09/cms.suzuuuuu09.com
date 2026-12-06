import type { ArticleDocument } from "@cms/api-contract/schemas";

export const TAB_SYNC_CHANNEL = "cms-article-sync";

export type TabSyncMessage =
  | { type: "opened"; tabId: string; articleId: string }
  | { type: "presence"; tabId: string; articleId: string; hasUnsynced: boolean }
  | { type: "local-edit"; tabId: string; articleId: string }
  | { type: "synced"; tabId: string; articleId: string; doc: ArticleDocument }
  | { type: "cleared"; tabId: string; articleId: string }
  | { type: "closed"; tabId: string; articleId: string };

export interface TabSyncClient {
  tabId: string;
  postOpened(articleId: string): void;
  postPresence(articleId: string, hasUnsynced: boolean): void;
  postLocalEdit(articleId: string): void;
  postSynced(doc: ArticleDocument): void;
  postCleared(articleId: string): void;
  postClosed(articleId: string): void;
  close(): void;
}

function makeTabId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}`;
}

/** Coordinates open tabs in the same browser so unsynced typing does not collide silently. */
export function createTabSync(onMessage: (message: TabSyncMessage) => void): TabSyncClient {
  const tabId = makeTabId();
  if (typeof BroadcastChannel === "undefined") {
    return {
      tabId,
      postOpened: () => {},
      postPresence: () => {},
      postLocalEdit: () => {},
      postSynced: () => {},
      postCleared: () => {},
      postClosed: () => {},
      close: () => {},
    };
  }

  const channel = new BroadcastChannel(TAB_SYNC_CHANNEL);
  channel.addEventListener("message", (event: MessageEvent<TabSyncMessage>) => {
    const data = event.data;
    if (!data || typeof data !== "object" || data.tabId === tabId) {
      return;
    }
    onMessage(data);
  });

  const post = (message: TabSyncMessage) => {
    try {
      channel.postMessage(message);
    } catch {
      // Closed channel during teardown is safe to ignore.
    }
  };

  return {
    tabId,
    postOpened(articleId) {
      post({ type: "opened", tabId, articleId });
    },
    postPresence(articleId, hasUnsynced) {
      post({ type: "presence", tabId, articleId, hasUnsynced });
    },
    postLocalEdit(articleId) {
      post({ type: "local-edit", tabId, articleId });
    },
    postSynced(doc) {
      post({ type: "synced", tabId, articleId: doc.id, doc });
    },
    postCleared(articleId) {
      post({ type: "cleared", tabId, articleId });
    },
    postClosed(articleId) {
      post({ type: "closed", tabId, articleId });
    },
    close() {
      channel.close();
    },
  };
}
