// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { undo } from "@codemirror/commands";
import { act } from "react";
import { describe, expect, it } from "vite-plus/test";
import { clearUnsyncedChange, loadUnsyncedChange } from "@/lib/unsynced-changes";
import {
  createFakeClient,
  FAST_TIMINGS,
  jsonOk,
  makeDoc,
  mountEditor,
  typeAtEnd,
} from "./editor-harness";
import { wait } from "./test-utils";

function findSaveButton(host: HTMLElement) {
  return [...host.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "保存",
  );
}

describe("CJK spacing on manual save (ADR-075)", () => {
  it("formats before saving from the 保存 button without showing a format notice", async () => {
    const id = "blog/cjk-manual-save.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: "日本語API\n" });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );

    const { handle, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 10_000 },
    });

    await act(async () => {
      findSaveButton(host)?.click();
      await wait(40);
    });

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.body).toBe("日本語 API\n");
    expect(handle.getMarkdown()).toBe("日本語 API\n");
    // No format notice is shown after formatting (the wording is not pinned).
    expect(host.textContent).not.toContain("整形");

    // A following manual save with nothing left to format stays quiet.
    await act(async () => {
      findSaveButton(host)?.click();
      await wait(20);
    });
    expect(host.textContent).not.toContain("整形");
    expect(patchCalls).toHaveLength(1);
  });

  it("formats on the Ctrl+S shortcut and keeps the result on the device without a commit", async () => {
    const id = "blog/cjk-ctrl-save.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: "日本語API" });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );

    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 10_000 },
    });

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }),
      );
      await wait(40);
    });

    expect(patchCalls).toHaveLength(0);
    expect((await loadUnsyncedChange(id))?.body).toBe("日本語 API");
    expect(host.textContent).not.toContain("整形");
  });

  it("undoes exactly the formatting in one step, keeping earlier typing", async () => {
    const id = "blog/cjk-undo.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: "日本語API" });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );

    const { handle, host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 10_000 },
    });

    await typeAtEnd(view, "X");
    await act(async () => {
      findSaveButton(host)?.click();
      await wait(40);
    });
    expect(patchCalls.at(-1)?.body).toBe("日本語 APIX");

    await act(async () => {
      undo(view);
    });

    expect(handle.getMarkdown()).toBe("日本語APIX");
  });

  it("autosave sends the body unformatted", async () => {
    const id = "blog/cjk-autosave.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: "日本語API" });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );

    const { handle, host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await typeAtEnd(view, "X");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 60));

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.body).toBe("日本語APIX");
    expect(handle.getMarkdown()).toBe("日本語APIX");
    expect(host.textContent).not.toContain("整形");
  });

  it("shows no status when the body is already formatted", async () => {
    const id = "blog/cjk-already-formatted.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: "日本語 API" });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );

    const { host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 10_000 },
    });

    await typeAtEnd(view, "X");
    await act(async () => {
      findSaveButton(host)?.click();
      await wait(40);
    });

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.body).toBe("日本語 APIX");
    expect(host.textContent).not.toContain("整形");
  });

  it("saves without formatting while IME composition is active", async () => {
    const id = "blog/cjk-composing.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: "日本語API" });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );

    const { host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 10_000 },
    });

    await typeAtEnd(view, "X");
    Object.defineProperty(view, "composing", { configurable: true, get: () => true });
    await act(async () => {
      findSaveButton(host)?.click();
      await wait(40);
    });

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.body).toBe("日本語APIX");
    expect(host.textContent).not.toContain("整形");
  });

  it("removes U+200B on manual save and restores it in one undo", async () => {
    const id = "blog/zwsp-undo.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: "日本語\u200bAPI" });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );

    const { handle, host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 10_000 },
    });

    await typeAtEnd(view, "X");
    await act(async () => {
      findSaveButton(host)?.click();
      await wait(40);
    });

    expect(patchCalls.at(-1)?.body).toBe("日本語 APIX");
    expect(handle.getMarkdown()).toBe("日本語 APIX");

    await act(async () => {
      undo(view);
    });

    expect(handle.getMarkdown()).toBe("日本語\u200bAPIX");
  });
});
