import type { ArticleDocument } from "@cms/api-contract/schemas";

export const TAB_SYNC_CHANNEL = "cms-article-sync";

export type TabSyncMessage =
  | { type: "synced"; tabId: string; articleId: string; doc: ArticleDocument }
  | { type: "local-edit"; tabId: string; articleId: string }
  | { type: "cleared"; tabId: string; articleId: string };

export interface TabSyncClient {
  tabId: string;
  postSynced(doc: ArticleDocument): void;
  postLocalEdit(articleId: string): void;
  postCleared(articleId: string): void;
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
      postSynced: () => {},
      postLocalEdit: () => {},
      postCleared: () => {},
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

  return {
    tabId,
    postSynced(doc) {
      channel.postMessage({
        type: "synced",
        tabId,
        articleId: doc.id,
        doc,
      } satisfies TabSyncMessage);
    },
    postLocalEdit(articleId) {
      channel.postMessage({ type: "local-edit", tabId, articleId } satisfies TabSyncMessage);
    },
    postCleared(articleId) {
      channel.postMessage({ type: "cleared", tabId, articleId } satisfies TabSyncMessage);
    },
    close() {
      channel.close();
    },
  };
}
