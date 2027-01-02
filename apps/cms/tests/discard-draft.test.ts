// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { clearUnsyncedChange, loadUnsyncedChange } from "@/lib/unsynced-changes";
import {
  alertText,
  createFakeClient,
  FAST_TIMINGS,
  holdArticleLock,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
  typeAtEnd,
} from "./editor-harness";
import { wait, waitFor } from "./test-utils";

const SLOW_REMOTE = { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 };

async function clickDiscard(host: HTMLElement) {
  const button = [...host.querySelectorAll("button")].find((b) => b.textContent === "下書きを破棄");
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
    await wait(50);
  });
}

describe("discarding a draft from the editor", () => {
  it("saves unsynced edits first, so the history keeps them, then hands back the main article", async () => {
    const id = "blog/discard-flush.md";
    await clearUnsyncedChange(id);
    Object.assign(window, { confirm: vi.fn(() => true) });
    const main = makeDoc({ id, hasDraft: false, revision: "main-rev", ref: "main" });
    const onDraftDiscarded = vi.fn();
    const { client, patchCalls, discardCalls } = createFakeClient(
      async (input) => jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
      undefined,
      undefined,
      async (input) =>
        jsonOk({ id: input.id, lifecycleId: "20261206T000000Z-abc123", article: main }),
    );
    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      hasDraft: true,
      client,
      syncTimings: SLOW_REMOTE,
      onDraftDiscarded,
    });

    await typeAtEnd(view, "最後の一文");
    await act(() => wait(FAST_TIMINGS.localSaveDelayMs + 30));
    await clickDiscard(host);

    expect(patchCalls).toHaveLength(1);
    expect(discardCalls).toEqual([{ id, revision: "rev-2" }]);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
    expect(onDraftDiscarded).toHaveBeenCalledWith(main);
  });

  it("does not discard when the unsynced edits cannot reach GitHub", async () => {
    const id = "blog/discard-save-fails.md";
    await clearUnsyncedChange(id);
    Object.assign(window, { confirm: vi.fn(() => true) });
    const onDraftDiscarded = vi.fn();
    const { client, discardCalls } = createFakeClient(
      async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"),
      undefined,
      undefined,
      async () => expect.unreachable("discard must not be sent"),
    );
    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      hasDraft: true,
      client,
      syncTimings: SLOW_REMOTE,
      onDraftDiscarded,
    });

    await typeAtEnd(view, "まだ要る");
    await act(() => wait(FAST_TIMINGS.localSaveDelayMs + 30));
    await clickDiscard(host);

    expect(discardCalls).toHaveLength(0);
    expect(onDraftDiscarded).not.toHaveBeenCalled();
    expect((await loadUnsyncedChange(id))?.body).toContain("まだ要る");
    expect(alertText(host)).toContain("破棄を中止しました");
  });

  it("asks to look again when another device saved in between", async () => {
    const id = "blog/discard-conflict.md";
    await clearUnsyncedChange(id);
    Object.assign(window, { confirm: vi.fn(() => true) });
    const onDraftDiscarded = vi.fn();
    const { client } = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      async () => jsonOk(makeDoc({ id, body: "別端末の内容\n", revision: "rev-9" })),
      async () => jsonErr(409, "REVISION_CONFLICT", "moved"),
    );
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      hasDraft: true,
      client,
      syncTimings: SLOW_REMOTE,
      onDraftDiscarded,
    });

    await clickDiscard(host);

    expect(onDraftDiscarded).not.toHaveBeenCalled();
    expect(alertText(host)).toContain("もう一度破棄してください");
  });

  it("locks the editor while the discard is in flight and keeps the text if it fails", async () => {
    const id = "blog/discard-locked.md";
    await clearUnsyncedChange(id);
    Object.assign(window, { confirm: vi.fn(() => true) });
    let answer!: (res: Response) => void;
    const { client } = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      undefined,
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      hasDraft: true,
      client,
      syncTimings: SLOW_REMOTE,
    });

    await clickDiscard(host);
    expect(host.querySelector(".cm-editor")?.closest("[inert]")).not.toBeNull();

    await act(async () => {
      answer(jsonErr(503, "UPSTREAM_UNAVAILABLE", "GitHub is not available right now."));
      await wait(20);
    });
    expect(alertText(host)).toContain(
      "サーバーに一時的に接続できませんでした。 しばらくしてからもう一度お試しください。（UPSTREAM_UNAVAILABLE）",
    );
    expect(host.querySelector(".cm-editor")?.closest("[inert]")).toBeNull();
    expect(view.state.doc.toString()).toBe(makeDoc({ id }).body);
  });

  it("completes the discard and keeps the lock until it finishes even if the tab is hidden mid-request", async () => {
    const id = "blog/discard-while-hidden.md";
    await clearUnsyncedChange(id);
    Object.assign(window, { confirm: vi.fn(() => true) });
    const main = makeDoc({ id, hasDraft: false, revision: "main-rev", ref: "main" });
    const onDraftDiscarded = vi.fn();
    let answerDiscard!: (res: Response) => void;
    const { client, discardCalls } = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      undefined,
      () =>
        new Promise<Response>((resolve) => {
          answerDiscard = resolve;
        }),
    );
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      hasDraft: true,
      client,
      syncTimings: SLOW_REMOTE,
      onDraftDiscarded,
    });

    await clickDiscard(host);
    expect(discardCalls).toHaveLength(1);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try {
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await wait(20);
      });
      await expect(holdArticleLock(id)).rejects.toThrow("article lock already held");

      await act(async () => {
        answerDiscard(
          jsonOk({ id: main.id, lifecycleId: "20261206T000000Z-abc123", article: main }),
        );
      });
      await waitFor(() => onDraftDiscarded.mock.calls.length === 1, "onDraftDiscarded called");
      expect(alertText(host)).not.toContain("未同期の変更を消せませんでした");

      let release: (() => void) | null = null;
      await waitFor(() => release !== null, "lock released after discard completes while hidden", {
        tick: async () => {
          try {
            release = await holdArticleLock(id);
          } catch {
            await act(() => wait(10));
          }
        },
      });
      (release as (() => void) | null)?.();
    } finally {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    }
  });

  it("does not reopen the article while the device still holds the discarded text", async () => {
    const id = "blog/discard-clear-fails.md";
    await clearUnsyncedChange(id);
    Object.assign(window, { confirm: vi.fn(() => true) });
    const onDraftDiscarded = vi.fn();
    const { client } = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      undefined,
      async (input) =>
        jsonOk({ id: input.id, lifecycleId: "20261206T000000Z-abc123", article: null }),
    );
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      hasDraft: true,
      client,
      syncTimings: SLOW_REMOTE,
      onDraftDiscarded,
    });
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(() => {
      throw new DOMException("broken", "UnknownError");
    });

    try {
      await clickDiscard(host);
    } finally {
      deleteSpy.mockRestore();
    }

    expect(onDraftDiscarded).not.toHaveBeenCalled();
    expect(alertText(host)).toContain("未同期の変更を消せませんでした");
    expect(host.querySelector(".cm-editor")?.closest("[inert]")).not.toBeNull();
  });

  it("says so when another device already discarded the draft", async () => {
    const id = "blog/discard-gone.md";
    await clearUnsyncedChange(id);
    Object.assign(window, { confirm: vi.fn(() => true) });
    const { client } = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      undefined,
      async () => jsonErr(409, "NO_DRAFT", "gone"),
    );
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      hasDraft: true,
      client,
      syncTimings: SLOW_REMOTE,
    });

    await clickDiscard(host);

    expect(alertText(host)).toContain("すでに破棄されています");
  });

  it("offers no discard for an article without a draft", async () => {
    const id = "blog/discard-none.md";
    const { client } = createFakeClient(async () => expect.unreachable("nothing to save"));
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      client,
    });

    const labels = [...host.querySelectorAll("button")].map((b) => b.textContent);
    expect(labels).not.toContain("下書きを破棄");
  });
});
