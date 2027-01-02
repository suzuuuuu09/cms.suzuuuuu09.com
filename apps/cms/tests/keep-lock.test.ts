// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { useArticleSync } from "@/lib/use-article-sync";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import { cleanups, holdArticleLock, makeDoc } from "./editor-harness";
import { wait, waitFor } from "./test-utils";

describe("keepLock article epoch safety", () => {
  it("ignores a release callback from an earlier visit to the same article", async () => {
    const idA = "blog/keep-lock-a.md";
    const idB = "blog/keep-lock-b.md";
    await clearUnsyncedChange(idA);
    await clearUnsyncedChange(idB);
    const remoteA = makeDoc({ id: idA, body: "記事A\n" });
    const remoteB = makeDoc({ id: idB, body: "記事B\n" });

    let resumedCount = 0;
    let latestSync: ReturnType<typeof useArticleSync> | null = null;
    function Harness({ articleId, remote }: { articleId: string; remote: typeof remoteA }) {
      latestSync = useArticleSync({
        articleId,
        articleType: "blog",
        remote,
        remoteMissing: false,
        isPublishedOnMain: false,
        syncPausedReason: null,
        onResumed: () => {
          resumedCount += 1;
        },
        onFrontmatterIssue: () => {},
      });
      return null;
    }

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    cleanups.push(async () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      await act(async () => root.unmount());
      host.remove();
    });

    const render = (articleId: string, remote: typeof remoteA) =>
      act(() => root.render(createElement(Harness, { articleId, remote })));

    render(idA, remoteA);
    await waitFor(() => resumedCount === 1, "article A resumed");
    const releaseA1 = latestSync!.keepLock();

    render(idB, remoteB);
    await waitFor(() => resumedCount === 2, "article B resumed");

    render(idA, remoteA);
    await waitFor(() => resumedCount === 3, "article A resumed second time");
    const releaseA2 = latestSync!.keepLock();

    // Calling the stale release from visit 1 must NOT decrement visit 2's count.
    releaseA1();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await wait(30);
    });
    await expect(holdArticleLock(idA)).rejects.toThrow("article lock already held");

    // Releasing visit 2's hold allows releasing the lock while hidden.
    await act(async () => {
      releaseA2();
      await wait(20);
    });
    let acquired: (() => void) | null = null;
    await waitFor(() => acquired !== null, "lock released after releaseA2", {
      tick: async () => {
        try {
          acquired = await holdArticleLock(idA);
        } catch {
          await act(() => wait(10));
        }
      },
    });
    (acquired as (() => void) | null)?.();
    vi.restoreAllMocks();
  });
});
