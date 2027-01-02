// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { clearUnsyncedChange, loadUnsyncedChange } from "@/lib/unsynced-changes";
import {
  cleanups,
  createFakeClient,
  FAST_TIMINGS,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
  statusSaveButton,
  typeAtEnd,
} from "./editor-harness";
import { wait, waitFor } from "./test-utils";

const NO_AUTO_SAVE = { ...FAST_TIMINGS, remoteSaveDelayMs: 60_000, remoteSaveMaxWaitMs: 60_000 };
const NO_TIMED_SAVE = { ...NO_AUTO_SAVE, localSaveDelayMs: 60_000, localSaveMaxWaitMs: 60_000 };

function saved(input: Record<string, unknown>, revision: string) {
  return jsonOk(
    makeDoc({
      id: String(input.id),
      body: String(input.body),
      frontmatterRaw: String(input.frontmatterRaw),
      revision,
    }),
  );
}

function listenAsOtherTab(articleId: string) {
  const channel = new BroadcastChannel("cms-article-sync");
  cleanups.push(() => channel.close());
  const heard: Array<Record<string, unknown>> = [];
  channel.addEventListener("message", (event: MessageEvent<Record<string, unknown>>) => {
    if (event.data.articleId === articleId) {
      heard.push(event.data);
    }
  });
  return { channel, heard, types: () => heard.map((message) => message.type) };
}

async function setVisibility(state: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await wait(30);
  });
}

describe("production save intervals", () => {
  it("writes to the device after 300ms and to the server after 1 second", async () => {
    const id = "blog/default-delays.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient((input) => saved(input, "rev-2"));
    const { view } = await mountEditor({ articleId: id, articleType: "blog", remote, client });

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await typeAtEnd(view, "追記");
      await act(() => vi.advanceTimersByTimeAsync(299));
      expect(await loadUnsyncedChange(id)).toBeUndefined();

      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(await loadUnsyncedChange(id)).toEqual({
        articleId: id,
        body: `${remote.body}追記`,
        frontmatterRaw: remote.frontmatterRaw,
        baseRevision: "rev-1",
        baseBody: remote.body,
        baseFrontmatterRaw: remote.frontmatterRaw,
        updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
        autosave: true,
      });

      await act(() => vi.advanceTimersByTimeAsync(699));
      expect(patchCalls).toHaveLength(0);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(patchCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("while typing never stops, writes to the device by 1 second and to the server by 10 seconds", async () => {
    const id = "blog/default-max-waits.md";
    await clearUnsyncedChange(id);
    const { client, patchCalls } = createFakeClient((input) => saved(input, "rev-2"));
    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      client,
    });
    const typeEvery = async (stepMs: number, untilMs: number) => {
      for (let elapsed = 0; elapsed < untilMs; elapsed += stepMs) {
        await typeAtEnd(view, "あ");
        await act(() => vi.advanceTimersByTimeAsync(stepMs));
      }
    };

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await typeEvery(200, 800);
      expect(await loadUnsyncedChange(id)).toBeUndefined();
      await typeEvery(200, 200);
      expect((await loadUnsyncedChange(id))?.body).toContain("あ");

      await typeEvery(800, 8_800);
      await typeEvery(199, 199);
      expect(patchCalls).toHaveLength(0);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(patchCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("saving around other work", () => {
  it("sends a manual save pressed during another save as soon as that one ends", async () => {
    const id = "blog/queued-manual-save.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    let finishFirstSave!: (response: Response) => void;
    const firstSave = new Promise<Response>((resolve) => {
      finishFirstSave = resolve;
    });
    const { client, patchCalls } = createFakeClient((input) =>
      patchCalls.length === 1 ? firstSave : saved(input, "rev-3"),
    );
    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: NO_AUTO_SAVE,
    });
    await typeAtEnd(view, "A");
    const button = statusSaveButton(host);
    await act(async () => {
      button?.click();
      button?.click();
      await wait(20);
    });
    await typeAtEnd(view, "B");
    expect(patchCalls).toHaveLength(1);
    await act(async () => {
      finishFirstSave(jsonOk(makeDoc({ id, body: `${remote.body}A`, revision: "rev-2" })));
      await wait(40);
    });

    expect(patchCalls.map(({ body, revision }) => [body, revision])).toEqual([
      [`${remote.body}A`, "rev-1"],
      [`${remote.body}AB`, "rev-2"],
    ]);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("waits for an in-flight save before publishing and proceeds with the saved revision", async () => {
    const id = "blog/publish-during-save.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    let finishSave!: (response: Response) => void;
    const slowSave = new Promise<Response>((resolve) => {
      finishSave = resolve;
    });
    const { client, patchCalls, publishCalls, publicationCheckCalls } = createFakeClient(
      () => slowSave,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => jsonOk({ id, commitSha: "0123456789abcdef" }),
      undefined,
      undefined,
      () =>
        jsonOk({
          frontmatterIssues: [],
          referenceIssues: [],
          assetsToCopy: [],
          missingAssets: [],
        }),
    );
    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      hasDraft: true,
      syncTimings: { ...NO_AUTO_SAVE, backoffInitialMs: 60_000, backoffMaxMs: 60_000 },
    });
    const publish = [...host.querySelectorAll("button")].find((b) => b.textContent === "公開");

    await typeAtEnd(view, "送信中");
    await act(async () => {
      statusSaveButton(host)?.click();
      publish?.click();
      await wait(40);
    });

    expect(patchCalls).toHaveLength(1);
    expect(publicationCheckCalls).toHaveLength(0);

    await act(async () => {
      finishSave(jsonOk(makeDoc({ id, body: `${remote.body}送信中`, revision: "rev-2" })));
      await wait(40);
    });

    expect(publicationCheckCalls).toEqual([id]);
    const confirmPublish = [
      ...host.querySelectorAll<HTMLButtonElement>("dialog[open] button"),
    ].find((b) => b.textContent === "公開する");
    expect(confirmPublish?.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      confirmPublish?.click();
      await wait(30);
    });
    expect(publishCalls).toEqual([{ id, revision: "rev-2" }]);
  });

  it("aborts publishing and keeps the text when an in-flight save fails", async () => {
    const id = "blog/publish-during-failed-save.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    let finishSave!: (response: Response) => void;
    const slowSave = new Promise<Response>((resolve) => {
      finishSave = resolve;
    });
    const { client, patchCalls, publicationCheckCalls } = createFakeClient(
      () => slowSave,
      ...(Array.from({ length: 9 }) as undefined[]),
      () => expect.unreachable("the check must not run when the save fails"),
    );
    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      hasDraft: true,
      syncTimings: { ...NO_AUTO_SAVE, backoffInitialMs: 60_000, backoffMaxMs: 60_000 },
    });
    const publish = [...host.querySelectorAll("button")].find((b) => b.textContent === "公開");

    await typeAtEnd(view, "失敗する保存");
    await act(async () => {
      statusSaveButton(host)?.click();
      publish?.click();
      await wait(30);
    });
    await act(async () => {
      finishSave(jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"));
      await wait(40);
    });

    expect(patchCalls).toHaveLength(1);
    expect(publicationCheckCalls).toHaveLength(0);
    expect(host.querySelector("dialog[open]")?.textContent).toContain("公開を中止しました");
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}失敗する保存`);
  });

  it("keeps text typed just before switching articles, under the article it was typed into", async () => {
    const firstId = "blog/switch-flush-from.md";
    const secondId = "blog/switch-flush-to.md";
    await clearUnsyncedChange(firstId);
    await clearUnsyncedChange(secondId);
    const firstRemote = makeDoc({ id: firstId });
    const secondRemote = makeDoc({ id: secondId, body: "別の記事\n", revision: "rev-other" });
    const { client, patchCalls } = createFakeClient((input) => saved(input, "rev-2"));
    const props = { articleType: "blog", client, syncTimings: NO_TIMED_SAVE } as const;
    const { view, rerender } = await mountEditor({
      ...props,
      articleId: firstId,
      remote: firstRemote,
    });

    await typeAtEnd(view, "直前");
    await rerender({ ...props, articleId: secondId, remote: secondRemote });
    await act(() => wait(50));

    expect(await loadUnsyncedChange(firstId)).toMatchObject({
      body: `${firstRemote.body}直前`,
      baseRevision: "rev-1",
    });
    expect(await loadUnsyncedChange(secondId)).toBeUndefined();
    expect(patchCalls).toHaveLength(0);
  });
});

describe("leaving the article", () => {
  it("writes the last words to the device and sends nothing afterwards", async () => {
    const id = "blog/leave.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient((input) => saved(input, "rev-2"));
    const { view, close } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...NO_TIMED_SAVE, remoteSaveDelayMs: 200 },
    });

    await typeAtEnd(view, "直前");
    await close();
    await wait(300);

    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}直前`);
    expect(patchCalls).toHaveLength(0);
  });

  it("tells other tabs when the browser puts the page away", async () => {
    const id = "blog/page-hide.md";
    await clearUnsyncedChange(id);
    const otherTab = listenAsOtherTab(id);
    const { client } = createFakeClient((input) => saved(input, "rev-2"));
    await mountEditor({ articleId: id, articleType: "blog", remote: makeDoc({ id }), client });

    window.dispatchEvent(new Event("pagehide"));

    await waitFor(() => otherTab.types().includes("closed"), "the closing announcement");
  });
});

describe("hiding and showing the page", () => {
  it("writes to the device and sends immediately on hiding, and retries a failed save on coming back", async () => {
    const id = "blog/hide-and-show.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient((input) =>
      patchCalls.length === 1
        ? jsonErr(503, "UPSTREAM_UNAVAILABLE", "down")
        : saved(input, "rev-2"),
    );
    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...NO_TIMED_SAVE, backoffInitialMs: 60_000, backoffMaxMs: 60_000 },
    });
    cleanups.push(() => setVisibility("visible"));

    await typeAtEnd(view, "移動中");
    await setVisibility("hidden");
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}移動中`);
    expect(patchCalls).toHaveLength(1);

    await setVisibility("visible");
    expect(patchCalls).toHaveLength(2);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });
});

describe("what other tabs are told", () => {
  it("announces opening, holding the lock, saving and leaving", async () => {
    const id = "blog/announcements.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const otherTab = listenAsOtherTab(id);
    const { client } = createFakeClient((input) => saved(input, "rev-2"));
    const { view, host, close } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: NO_AUTO_SAVE,
    });

    await typeAtEnd(view, "x");
    await act(async () => {
      const end = view.state.doc.length;
      view.dispatch({ changes: { from: end - 1, to: end, insert: "" } });
    });
    await typeAtEnd(view, "y");
    await act(async () => {
      statusSaveButton(host)?.click();
      await wait(30);
    });
    await close();
    await waitFor(() => otherTab.types().includes("closed"), "the closing announcement");

    expect(otherTab.types()).toEqual(["opened", "local-edit", "synced", "closed"]);
    expect(otherTab.heard.find(({ type }) => type === "synced")?.doc).toMatchObject({
      revision: "rev-2",
      body: `${remote.body}y`,
    });
  });

  it("keeps repeating presence every 30 seconds while holding the article lock", async () => {
    const id = "blog/heartbeat.md";
    await clearUnsyncedChange(id);
    const otherTab = listenAsOtherTab(id);
    const { client } = createFakeClient((input) => saved(input, "rev-2"));
    try {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      await mountEditor({
        articleId: id,
        articleType: "blog",
        remote: makeDoc({ id }),
        client,
        syncTimings: NO_AUTO_SAVE,
      });

      otherTab.channel.postMessage({ type: "opened", tabId: "other-tab", articleId: id });
      await act(() => vi.advanceTimersByTimeAsync(90_000));

      const claims = () =>
        otherTab.heard.filter(
          ({ type, hasUnsynced }) => type === "presence" && hasUnsynced === true,
        );
      await waitFor(() => claims().length >= 3, "repeated claims");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("IME composition during auto-save", () => {
  it("defers the 1s debounce save while composing and sends once composition ends", async () => {
    const id = "blog/ime-defer-save.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient((input) => saved(input, "rev-2"));
    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: {
        ...FAST_TIMINGS,
        remoteSaveDelayMs: 1_000,
        remoteSaveMaxWaitMs: 10_000,
      },
    });

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      Object.defineProperty(view, "composing", { configurable: true, get: () => true });
      await typeAtEnd(view, "へんかん");
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(patchCalls).toHaveLength(0);

      Object.defineProperty(view, "composing", { configurable: true, get: () => false });
      await act(() => vi.advanceTimersByTimeAsync(150));
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]?.body).toBe(`${remote.body}へんかん`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still sends at the 10s max wait even while composing", async () => {
    const id = "blog/ime-max-wait-save.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient((input) => saved(input, "rev-2"));
    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: {
        ...FAST_TIMINGS,
        remoteSaveDelayMs: 1_000,
        remoteSaveMaxWaitMs: 10_000,
      },
    });

    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      Object.defineProperty(view, "composing", { configurable: true, get: () => true });
      await typeAtEnd(view, "ながいへんかん");
      await act(() => vi.advanceTimersByTimeAsync(9_999));
      expect(patchCalls).toHaveLength(0);

      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]?.body).toBe(`${remote.body}ながいへんかん`);
    } finally {
      vi.useRealTimers();
    }
  });
});
