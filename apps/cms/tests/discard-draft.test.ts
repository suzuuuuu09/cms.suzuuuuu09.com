// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { clearUnsyncedChange, loadUnsyncedChange } from "@/lib/unsynced-changes";
import {
  alertText,
  createFakeClient,
  FAST_TIMINGS,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
  typeAtEnd,
  wait,
} from "./editor-harness";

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
