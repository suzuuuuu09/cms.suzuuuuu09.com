// @vitest-environment happy-dom
import { undo } from "@codemirror/commands";
import type { AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ArticleEditor, LOCAL_SAVE_DELAY_MS } from "@/components/article-editor";
import type { UnsyncedChange } from "@/lib/unsynced-changes";
import { createEditorHost, createFakeClient, jsonErr, jsonOk, makeDoc } from "./editor-harness";
import { wait, waitFor } from "./test-utils";
import { typeText } from "./type-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const storage = vi.hoisted(() => ({
  readFails: false,
  readRecords: false,
  conflictWriteFails: false,
  conflictDeleteFails: false,
  conflictDeleteFailKeys: new Set<string>(),
  gateConflictDelete: false,
  conflictDeleteResolvers: [] as Array<() => void>,
  writeFails: false,
  deleteFails: false,
  gateDelete: false,
  deleteResolvers: [] as Array<() => void>,
  deleteCalls: 0,
  records: new Map<string, UnsyncedChange>(),
  conflictRecords: new Map<string, unknown>(),
  written: [] as UnsyncedChange[],
}));

vi.mock("idb-keyval", () => ({
  createStore: (dbName: string) => ({ dbName }),
  get: async (key: string, store?: { dbName?: string }) => {
    if (storage.readFails) {
      throw new Error("IndexedDB is blocked");
    }
    if (store?.dbName === "cms-conflicts") {
      return storage.conflictRecords.get(key);
    }
    return storage.readRecords ? storage.records.get(key) : undefined;
  },
  set: async (key: string, value: UnsyncedChange, store?: { dbName?: string }) => {
    if (store?.dbName === "cms-conflicts") {
      if (storage.conflictWriteFails) {
        throw new Error("QuotaExceededError");
      }
      storage.conflictRecords.set(key, value);
      return;
    }
    if (storage.writeFails) {
      throw new Error("QuotaExceededError");
    }
    storage.written.push(value);
    storage.records.set(key, value);
  },
  del: async (key: string, store?: { dbName?: string }) => {
    if (store?.dbName === "cms-conflicts") {
      if (storage.gateConflictDelete) {
        await new Promise<void>((resolve) => {
          storage.conflictDeleteResolvers.push(resolve);
        });
      }
      if (storage.conflictDeleteFails || storage.conflictDeleteFailKeys.has(key)) {
        throw new Error("conflict delete failed");
      }
      storage.conflictRecords.delete(key);
      return;
    }
    storage.deleteCalls += 1;
    if (storage.gateDelete) {
      await new Promise<void>((resolve) => {
        storage.deleteResolvers.push(resolve);
      });
    }
    if (storage.deleteFails) {
      throw new Error("delete failed");
    }
    storage.records.delete(key);
  },
  keys: async () => [],
}));

const remote = { body: "本文\n", frontmatterRaw: "title: a\n", revision: "rev-1" };

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  storage.readFails = false;
  storage.readRecords = false;
  storage.conflictWriteFails = false;
  storage.conflictDeleteFails = false;
  storage.conflictDeleteFailKeys.clear();
  storage.gateConflictDelete = false;
  for (const resolve of storage.conflictDeleteResolvers.splice(0)) {
    resolve();
  }
  storage.writeFails = false;
  storage.deleteFails = false;
  storage.gateDelete = false;
  for (const resolve of storage.deleteResolvers.splice(0)) {
    resolve();
  }
  storage.deleteCalls = 0;
  storage.records.clear();
  storage.conflictRecords.clear();
  storage.written = [];
});

type EditorExtraProps = Pick<
  Parameters<typeof ArticleEditor>[0],
  | "syncPausedReason"
  | "backlinks"
  | "client"
  | "syncTimings"
  | "remoteMissing"
  | "hasDraft"
  | "onMain"
  | "onUnsyncedChange"
  | "onStorageSaveProblemChange"
  | "onDraftDiscarded"
  | "onArticleRecreated"
  | "onArticleDeleted"
>;

async function openEditor(extraProps: EditorExtraProps = {}) {
  const { host, container, slots } = createEditorHost();
  const root = createRoot(container);
  const handleRef = { current: null as AtomicCodeMirrorEditorHandle | null };

  const renderWithRemote = (nextRemote: typeof remote) =>
    act(async () => {
      root.render(
        createElement(ArticleEditor, {
          articleId: "blog/a.md",
          articleType: "blog",
          remote: nextRemote,
          editorHandleRef: handleRef,
          ...slots,
          ...extraProps,
        }),
      );
    });

  await renderWithRemote(remote);
  for (let attempt = 0; attempt < 50 && !handleRef.current; attempt += 1) {
    await act(() => wait(10));
  }

  const handle = handleRef.current;
  const contentDom = handle?.getContentDOM();
  const view = contentDom ? EditorView.findFromDOM(contentDom) : null;
  if (!handle || !view) {
    throw new Error("editor did not mount");
  }

  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { handle, view, host, receiveRemote: renderWithRemote };
}

function alertText(host: HTMLElement) {
  return [...host.querySelectorAll('[role="alert"]')].map((node) => node.textContent).join("\n");
}

describe("when device storage fails", () => {
  it("opens the remote body and says the device copy could not be read", async () => {
    storage.readFails = true;

    const { handle, host } = await openEditor();

    expect(handle.getMarkdown()).toBe(remote.body);
    expect(alertText(host)).toContain("端末の保存領域を読み込めません");
  });

  it("distinguishes not-yet-saved from device-saved in the announced status", async () => {
    const { view, host } = await openEditor();
    const statusText = () => host.querySelector('[aria-live="polite"]')?.textContent;

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "追記");
    });

    expect(statusText()).toContain("端末に未保存");
    expect(host.querySelector('[aria-live="polite"]')?.getAttribute("role")).toBe("status");

    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));
    expect(statusText()).toContain("端末に保存済み・サーバー待ち");
  });

  it("guards leaving and offers copying the full text while the device save fails", async () => {
    storage.writeFails = true;
    const { view, host } = await openEditor();

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "追記");
    });
    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));
    expect(alertText(host)).toContain("端末に保存できませんでした");
    expect(storage.written).toEqual([]);

    const blocked = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(blocked);
    expect(blocked.defaultPrevented).toBe(true);

    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const copyButton = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("本文と Frontmatter をコピー"),
    );
    expect(copyButton).toBeDefined();
    await act(async () => {
      copyButton?.click();
      await wait(20);
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copied).toContain("title: a");
    expect(copied).toContain(`${remote.body}追記`);
    expect(host.textContent).toContain("コピーしました");

    storage.writeFails = false;
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
      await wait(30);
    });
    expect(storage.written.at(-1)?.body).toBe(`${remote.body}追記`);
    expect(alertText(host)).not.toContain("端末に保存できませんでした");
    const allowed = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(allowed);
    expect(allowed.defaultPrevented).toBe(false);
  });

  it("asks before following an in-app link while the device save fails", async () => {
    storage.writeFails = true;
    const { view, host } = await openEditor({
      backlinks: {
        articles: [{ id: "blog/other.md", title: "別記事" } as never],
        failed: false,
      },
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "追記");
    });
    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));

    await act(async () => {
      [...host.querySelectorAll("button")].find((b) => b.textContent === "バックリンク")?.click();
    });
    const link = host.querySelector('a[href="/edit?id=blog%2Fother.md"]');
    expect(link).not.toBeNull();

    const confirm = vi.fn(() => false);
    Object.assign(window, { confirm });
    await act(async () => {
      link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      await wait(10);
    });
    expect(confirm).toHaveBeenCalledTimes(1);

    confirm.mockImplementation(() => true);
    await act(async () => {
      link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      await wait(10);
    });
    expect(confirm).toHaveBeenCalledTimes(2);
    const blockedAgain = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(blockedAgain);
    expect(blockedAgain.defaultPrevented).toBe(true);

    await act(async () => {
      link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      window.dispatchEvent(new Event("pagehide"));
      await wait(10);
    });
    expect(confirm).toHaveBeenCalledTimes(3);
    const allowed = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(allowed);
    expect(allowed.defaultPrevented).toBe(false);
  });

  it("does not ask or arm the leave confirmation for clicks that keep this page", async () => {
    storage.writeFails = true;
    const { view, host } = await openEditor({
      backlinks: {
        articles: [{ id: "blog/other.md", title: "別記事" } as never],
        failed: false,
      },
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "追記");
    });
    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));

    await act(async () => {
      [...host.querySelectorAll("button")].find((b) => b.textContent === "バックリンク")?.click();
    });
    const link = host.querySelector<HTMLAnchorElement>('a[href="/edit?id=blog%2Fother.md"]');
    expect(link).not.toBeNull();
    const originalHref = link?.getAttribute("href");

    const confirm = vi.fn(() => false);
    Object.assign(window, { confirm });
    const click = async (init: MouseEventInit) => {
      await act(async () => {
        link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
        await wait(5);
      });
    };

    // New-tab clicks (modifier, middle button), _blank, download and
    // same-page hash jumps never unload this document: no question, and —
    // the leak this guards — no armed flag left for the next real close.
    await click({ ctrlKey: true });
    await click({ metaKey: true });
    await click({ shiftKey: true });
    await click({ button: 1 });
    link?.setAttribute("target", "_blank");
    await click({});
    link?.removeAttribute("target");
    link?.setAttribute("download", "");
    await click({});
    link?.removeAttribute("download");
    link?.setAttribute("href", "#見出し");
    await click({});
    if (originalHref) {
      link?.setAttribute("href", originalHref);
    }

    expect(confirm).not.toHaveBeenCalled();
    const stillGuarded = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(stillGuarded);
    expect(stillGuarded.defaultPrevented).toBe(true);

    const plainClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      link?.dispatchEvent(plainClick);
      await wait(5);
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(plainClick.defaultPrevented).toBe(true);
  });

  it("reloads for re-login without asking once the edits are on this device", async () => {
    const reload = vi.fn();
    Object.defineProperty(window.location, "reload", {
      configurable: true,
      value: reload,
    });
    const confirm = vi.fn(() => true);
    Object.assign(window, { confirm });
    const { view, host } = await openEditor({ syncPausedReason: "auth" });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "追記");
    });
    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));
    expect(storage.written.at(-1)?.body).toBe(`${remote.body}追記`);

    const reloginButton = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("再ログインする"),
    );
    expect(reloginButton).toBeDefined();
    await act(async () => {
      reloginButton?.click();
      await wait(20);
    });

    expect(reload).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  });

  it("confirms before re-login reload when the edits cannot be saved on this device", async () => {
    storage.writeFails = true;
    const reload = vi.fn();
    Object.defineProperty(window.location, "reload", {
      configurable: true,
      value: reload,
    });
    const confirm = vi.fn(() => false);
    Object.assign(window, { confirm });
    const { view, host } = await openEditor({ syncPausedReason: "auth" });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "追記");
    });
    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));

    const reloginButton = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("再ログインする"),
    );
    expect(reloginButton).toBeDefined();

    await act(async () => {
      reloginButton?.click();
      await wait(20);
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();

    confirm.mockImplementation(() => true);
    await act(async () => {
      reloginButton?.click();
      await wait(20);
    });
    expect(reload).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  });

  it("keeps text typed while a post-save clear is pending recorded and unsynced", async () => {
    let resolveFirst!: (res: Response) => void;
    let patchAttempts = 0;
    const fake = createFakeClient(() => {
      patchAttempts += 1;
      if (patchAttempts === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new Promise<Response>(() => {});
    });
    const onUnsyncedChange = vi.fn();
    const { view, host } = await openEditor({
      client: fake.client,
      syncTimings: {
        localSaveDelayMs: 20,
        localSaveMaxWaitMs: 80,
        remoteSaveDelayMs: 30,
        remoteSaveMaxWaitMs: 90,
      },
      onUnsyncedChange,
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "A");
    });
    await waitFor(() => fake.patchCalls.length === 1, "first patch to start");
    expect(storage.records.get("blog/a.md")?.body).toBe(`${remote.body}A`);

    storage.gateDelete = true;
    const deletesBefore = storage.deleteCalls;
    await act(async () => {
      resolveFirst(
        jsonOk(
          makeDoc({
            id: "blog/a.md",
            body: `${remote.body}A`,
            frontmatterRaw: remote.frontmatterRaw,
            revision: "rev-2",
          }),
        ),
      );
      await wait(10);
    });
    await waitFor(() => storage.deleteCalls > deletesBefore, "post-save clear to start");

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "B");
      await wait(60);
    });
    expect(storage.records.get("blog/a.md")?.body).toBe(`${remote.body}A`);

    storage.gateDelete = false;
    for (const resolve of storage.deleteResolvers.splice(0)) {
      resolve();
    }
    await waitFor(
      () => storage.records.get("blog/a.md")?.body === `${remote.body}AB`,
      "newer text to be recorded after the clear",
    );

    expect(host.querySelector('[role="status"]')?.textContent ?? "").not.toMatch(/^保存済み/);
    expect(onUnsyncedChange.mock.calls.some(([, value]) => value === false)).toBe(false);
  });

  it("clears the device-save warning once a remote save lands and the clear does too", async () => {
    const fake = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id: "blog/a.md",
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );
    const onStorageSaveProblemChange = vi.fn();
    storage.writeFails = true;
    const { view, host } = await openEditor({
      client: fake.client,
      syncTimings: {
        localSaveDelayMs: 20,
        localSaveMaxWaitMs: 80,
        remoteSaveDelayMs: 250,
        remoteSaveMaxWaitMs: 400,
      },
      onStorageSaveProblemChange,
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "追記");
    });
    await waitFor(
      () => alertText(host).includes("端末に保存できませんでした"),
      "device-save warning",
    );

    storage.writeFails = false;
    await waitFor(
      () =>
        fake.patchCalls.length === 1 &&
        (host.querySelector('[role="status"]')?.textContent ?? "").startsWith("保存済み"),
      "remote save to land",
    );

    expect(alertText(host)).not.toContain("端末に保存できませんでした");
    expect(onStorageSaveProblemChange.mock.calls.at(-1)).toEqual([false]);
  });

  it("clears the device-save warning when the same text arrives from the remote", async () => {
    storage.writeFails = true;
    const { view, host, receiveRemote } = await openEditor({
      syncTimings: { localSaveDelayMs: 20, localSaveMaxWaitMs: 80 },
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "追記");
    });
    await waitFor(
      () => alertText(host).includes("端末に保存できませんでした"),
      "device-save warning",
    );

    await receiveRemote({ ...remote, body: `${remote.body}追記`, revision: "rev-2" });
    await act(() => wait(20));

    expect(host.querySelector('[role="status"]')?.textContent ?? "").toMatch(/^保存済み/);
    expect(alertText(host)).not.toContain("端末に保存できませんでした");
    const leave = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(false);
  });

  it("keeps the device-save warning when the same text arrives but the old record cannot be deleted", async () => {
    const { view, host, receiveRemote } = await openEditor({
      syncTimings: { localSaveDelayMs: 20, localSaveMaxWaitMs: 80 },
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "古い");
    });
    await waitFor(() => storage.records.has("blog/a.md"), "first edit to be recorded");

    storage.writeFails = true;
    storage.deleteFails = true;
    await act(async () => typeText(view, "新しい"));
    await waitFor(
      () => alertText(host).includes("端末に保存できませんでした"),
      "device-save warning",
    );

    await receiveRemote({ ...remote, body: `${remote.body}古い新しい`, revision: "rev-2" });
    await act(() => wait(20));

    expect(host.querySelector('[role="status"]')?.textContent ?? "").toMatch(/^保存済み/);
    expect(storage.records.get("blog/a.md")?.body).toBe(`${remote.body}古い`);
    expect(alertText(host)).toContain("端末に保存できませんでした");
  });

  it("keeps the device-save warning for text typed while the matched record is being deleted", async () => {
    storage.writeFails = true;
    const { view, host, receiveRemote } = await openEditor({
      syncTimings: { localSaveDelayMs: 5_000, localSaveMaxWaitMs: 5_000 },
    });
    const typeAtEnd = (text: string) =>
      act(async () => {
        view.dispatch({ selection: { anchor: view.state.doc.length } });
        typeText(view, text);
      });

    await typeAtEnd("追記");
    window.dispatchEvent(new Event("pagehide"));
    await waitFor(
      () => alertText(host).includes("端末に保存できませんでした"),
      "device-save warning",
    );

    storage.gateDelete = true;
    await receiveRemote({ ...remote, body: `${remote.body}追記`, revision: "rev-2" });
    await waitFor(() => storage.deleteResolvers.length === 1, "record delete to start");
    await typeAtEnd("さらに入力");
    storage.gateDelete = false;
    await act(async () => {
      storage.deleteResolvers.splice(0).forEach((resolve) => resolve());
      await wait(20);
    });

    expect(alertText(host)).toContain("端末に保存できませんでした");
    const leave = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
  });

  it("clears the device-save warning after discarding the local changes", async () => {
    storage.writeFails = true;
    const { view, host, handle } = await openEditor({
      remoteMissing: true,
      syncTimings: { localSaveDelayMs: 20, localSaveMaxWaitMs: 80 },
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "破棄する入力");
    });
    await waitFor(
      () => alertText(host).includes("端末に保存できませんでした"),
      "device-save warning",
    );

    Object.assign(window, { confirm: vi.fn(() => true) });
    const discardButton = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("未同期の変更を破棄"),
    );
    expect(discardButton).toBeDefined();
    await act(async () => {
      discardButton?.click();
      await wait(30);
    });

    expect(handle.getMarkdown()).toBe(remote.body);
    expect(alertText(host)).not.toContain("端末に保存できませんでした");
  });

  it("keeps everything when discarding the local changes fails to delete the record", async () => {
    const onUnsyncedChange = vi.fn();
    const { view, host, handle } = await openEditor({
      remoteMissing: true,
      syncTimings: { localSaveDelayMs: 20, localSaveMaxWaitMs: 80 },
      onUnsyncedChange,
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "消えていない入力");
    });
    await waitFor(
      () => storage.records.get("blog/a.md")?.body === `${remote.body}消えていない入力`,
      "typed text to be recorded",
    );

    storage.deleteFails = true;
    Object.assign(window, { confirm: vi.fn(() => true) });
    const discardButton = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("未同期の変更を破棄"),
    );
    await act(async () => {
      discardButton?.click();
      await wait(40);
    });

    expect(storage.records.get("blog/a.md")?.body).toBe(`${remote.body}消えていない入力`);
    expect(handle.getMarkdown()).toBe(`${remote.body}消えていない入力`);
    expect(onUnsyncedChange.mock.calls.some(([, value]) => value === false)).toBe(false);
    expect(alertText(host)).toContain("端末に保存できませんでした");
    expect(alertText(host)).toContain("破棄できませんでした");

    storage.deleteFails = false;
    await act(async () => {
      discardButton?.click();
      await wait(40);
    });
    expect(handle.getMarkdown()).toBe(remote.body);
    expect(storage.records.has("blog/a.md")).toBe(false);
    expect(alertText(host)).not.toContain("端末に保存できませんでした");
  });

  it("clears the device-save warning after a fully successful recreate", async () => {
    const onArticleRecreated = vi.fn();
    const fake = createFakeClient(
      async (input) =>
        jsonOk(
          makeDoc({
            id: "blog/a.md",
            body: String(input.body),
            frontmatterRaw: String(input.frontmatterRaw),
            revision: "rev-new-2",
          }),
        ),
      async () =>
        jsonOk(makeDoc({ id: "blog/a.md", body: "## 概要\n", revision: "rev-new-1" }), 201),
    );
    storage.writeFails = true;
    const { view, host } = await openEditor({
      remoteMissing: true,
      client: fake.client,
      syncTimings: { localSaveDelayMs: 20, localSaveMaxWaitMs: 80 },
      onArticleRecreated,
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "再作成で救う入力");
    });
    await waitFor(
      () => alertText(host).includes("端末に保存できませんでした"),
      "device-save warning",
    );

    storage.writeFails = false;
    const recreateButton = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新しい記事として再作成"),
    );
    expect(recreateButton).toBeDefined();
    await act(async () => {
      recreateButton?.click();
      await wait(60);
    });

    expect(fake.patchCalls).toHaveLength(1);
    expect(onArticleRecreated).toHaveBeenCalledWith(
      expect.objectContaining({ id: "blog/a.md", revision: "rev-new-2" }),
    );
    expect(alertText(host)).not.toContain("端末に保存できませんでした");
  });

  it("keeps the device-save warning when the post-save delete fails, and clears it after the draft discard", async () => {
    const main = makeDoc({ id: "blog/a.md", hasDraft: false, revision: "main-rev", ref: "main" });
    const fake = createFakeClient(
      async (input) =>
        jsonOk(
          makeDoc({
            id: "blog/a.md",
            body: String(input.body),
            frontmatterRaw: String(input.frontmatterRaw),
            revision: "rev-2",
          }),
        ),
      undefined,
      undefined,
      async () => jsonOk({ id: "blog/a.md", lifecycleId: "lc-1", article: main }),
    );
    const onDraftDiscarded = vi.fn();
    storage.writeFails = true;
    storage.deleteFails = true;
    const { view, host } = await openEditor({
      client: fake.client,
      hasDraft: true,
      syncTimings: {
        localSaveDelayMs: 20,
        localSaveMaxWaitMs: 80,
        remoteSaveDelayMs: 40,
        remoteSaveMaxWaitMs: 120,
      },
      onDraftDiscarded,
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "最後の一文");
    });
    await waitFor(() => fake.patchCalls.length >= 1, "remote save to land");
    await act(() => wait(40));
    expect(alertText(host)).toContain("端末に保存できませんでした");

    storage.writeFails = false;
    storage.deleteFails = false;
    Object.assign(window, { confirm: vi.fn(() => true) });
    const discardButton = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "下書きを破棄",
    );
    expect(discardButton).toBeDefined();
    await act(async () => {
      discardButton?.click();
    });
    await waitFor(() => onDraftDiscarded.mock.calls.length === 1, "draft discard to hand back");
    await act(() => wait(20));

    expect(alertText(host)).not.toContain("端末に保存できませんでした");
  });

  it("clears the device-save warning once a recreate that could not send the edits records them", async () => {
    const onArticleRecreated = vi.fn();
    const fake = createFakeClient(
      async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down"),
      async () =>
        jsonOk(makeDoc({ id: "blog/a.md", body: "## 概要\n", revision: "rev-new-1" }), 201),
    );
    storage.writeFails = true;
    const { view, host } = await openEditor({
      remoteMissing: true,
      client: fake.client,
      syncTimings: { localSaveDelayMs: 20, localSaveMaxWaitMs: 80 },
      onArticleRecreated,
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "送れなかった入力");
    });
    await waitFor(
      () => alertText(host).includes("端末に保存できませんでした"),
      "device-save warning",
    );

    storage.writeFails = false;
    const recreateButton = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新しい記事として再作成"),
    );
    await act(async () => recreateButton?.click());
    await waitFor(() => onArticleRecreated.mock.calls.length === 1, "recreate to finish");

    expect(storage.records.get("blog/a.md")?.body).toBe(`${remote.body}送れなかった入力`);
    expect(alertText(host)).not.toContain("端末に保存できませんでした");
    expect(host.textContent).toContain("端末に保存済み・サーバー待ち");
  });

  it("keeps the device-save warning when a title edited during a failed recreate is not recorded", async () => {
    const onArticleRecreated = vi.fn();
    let answerPatch!: (response: Response) => void;
    const patchGate = new Promise<Response>((resolve) => {
      answerPatch = resolve;
    });
    const fake = createFakeClient(
      () => patchGate,
      async () =>
        jsonOk(makeDoc({ id: "blog/a.md", body: "## 概要\n", revision: "rev-new-1" }), 201),
    );
    storage.writeFails = true;
    const { view, host } = await openEditor({
      remoteMissing: true,
      client: fake.client,
      syncTimings: { localSaveDelayMs: 5_000, localSaveMaxWaitMs: 5_000 },
      onArticleRecreated,
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "送れなかった入力");
    });
    window.dispatchEvent(new Event("pagehide"));
    await waitFor(
      () => alertText(host).includes("端末に保存できませんでした"),
      "device-save warning",
    );

    storage.writeFails = false;
    const recreateButton = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新しい記事として再作成"),
    );
    await act(async () => recreateButton?.click());
    await waitFor(() => fake.patchCalls.length === 1, "edits to be sent");

    const title = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="タイトル"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        title,
        "送信中に変えた題",
      );
      title?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(title?.value).toBe("送信中に変えた題");
    answerPatch(jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down"));
    await waitFor(() => onArticleRecreated.mock.calls.length === 1, "recreate to finish");

    expect(storage.records.get("blog/a.md")?.frontmatterRaw).not.toContain("送信中に変えた題");
    expect(alertText(host)).toContain("端末に保存できませんでした");
  });

  it("clears the device-save warning after deleting the article", async () => {
    const onArticleDeleted = vi.fn();
    const fake = createFakeClient(
      async (input) =>
        jsonOk(
          makeDoc({
            id: "blog/a.md",
            body: String(input.body),
            frontmatterRaw: String(input.frontmatterRaw),
            revision: "rev-2",
          }),
        ),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => jsonOk({ id: "blog/a.md", commitSha: "0123456789abcdef" }),
      undefined,
      async () => jsonOk([]),
    );
    storage.writeFails = true;
    storage.deleteFails = true;
    const { view, host } = await openEditor({
      client: fake.client,
      onMain: true,
      syncTimings: { localSaveDelayMs: 20, localSaveMaxWaitMs: 80, remoteSaveDelayMs: 40 },
      onArticleDeleted,
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "追記");
    });
    await waitFor(
      () =>
        fake.patchCalls.length === 1 &&
        (host.querySelector('[role="status"]')?.textContent ?? "").startsWith("保存済み"),
      "remote save to land",
    );
    expect(alertText(host)).toContain("端末に保存できませんでした");

    storage.writeFails = false;
    storage.deleteFails = false;
    const buttonByName = (name: string) =>
      [...host.querySelectorAll("button")].find((button) => button.textContent === name);
    await act(async () => buttonByName("削除")?.click());
    await waitFor(() => buttonByName("削除する")?.disabled === false, "delete confirm to be ready");
    await act(async () => buttonByName("削除する")?.click());
    await waitFor(() => onArticleDeleted.mock.calls.length === 1, "delete to finish");

    expect(alertText(host)).not.toContain("端末に保存できませんでした");
  });

  it("warns when saving the pending conflict record fails", async () => {
    storage.conflictWriteFails = true;
    const { client, patchCalls } = createFakeClient(
      async () => jsonErr(409, "REVISION_CONFLICT", "conflict"),
      undefined,
      async () => jsonOk(makeDoc({ id: "blog/a.md", body: "別端末の本文\n", revision: "rev-2" })),
    );
    const { view, host } = await openEditor({
      client,
      syncTimings: { localSaveDelayMs: 20, localSaveMaxWaitMs: 60, remoteSaveDelayMs: 40 },
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "端末の追記");
    });
    await waitFor(() => patchCalls.length >= 1, "PATCH sent");
    await waitFor(
      () => alertText(host).includes("端末に保存できませんでした"),
      "conflict write failure warning",
    );
  });

  it("warns and queues a clean rewrite when clearing an undone edit fails on 503", async () => {
    let answerPatch!: (res: Response) => void;
    const { client, patchCalls } = createFakeClient(
      () =>
        new Promise<Response>((resolve) => {
          answerPatch = resolve;
        }),
    );
    const { view, host } = await openEditor({
      client,
      syncTimings: {
        localSaveDelayMs: 20,
        localSaveMaxWaitMs: 60,
        remoteSaveDelayMs: 60_000,
        backoffInitialMs: 60_000,
      },
    });

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "取り消す文字");
    });
    const saveBtn = () =>
      [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        b.getAttribute("aria-label")?.startsWith("今すぐ保存"),
      );
    await waitFor(() => saveBtn() !== undefined, "save button");
    await act(async () => saveBtn()!.click());
    await waitFor(() => patchCalls.length === 1, "PATCH started");

    await act(async () => {
      undo(view);
      await wait(10);
    });
    expect(view.state.doc.toString()).toBe("本文\n");

    storage.deleteFails = true;
    await act(async () => {
      answerPatch(jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"));
    });
    await waitFor(
      () => alertText(host).includes("端末に保存できませんでした"),
      "device-save warning after failed delete on undone 503",
    );
    expect(host.querySelector('[role="status"]')?.textContent ?? "").not.toMatch(/^保存済み/);
    expect(storage.records.get("blog/a.md")?.body).toBe("本文\n取り消す文字");

    storage.deleteFails = false;
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
      await wait(30);
    });
    expect(storage.records.get("blog/a.md")).toBeUndefined();
    expect(alertText(host)).not.toContain("端末に保存できませんでした");
  });

  it("keeps edits typed while clearing a pending conflict on a non-409 error path", async () => {
    storage.readRecords = true;
    let answerPatch!: (res: Response) => void;
    const { client, patchCalls } = createFakeClient(
      () =>
        new Promise<Response>((resolve) => {
          answerPatch = resolve;
        }),
    );
    storage.gateConflictDelete = true;
    storage.records.set("blog/a.md", {
      articleId: "blog/a.md",
      body: remote.body,
      frontmatterRaw: "title: b\n",
      baseRevision: "rev-0",
      baseBody: remote.body,
      baseFrontmatterRaw: remote.frontmatterRaw,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    storage.conflictRecords.set("blog/a.md", {
      kind: "conflict",
      reason: "hunks",
      body: [{ kind: "ok", text: remote.body }],
      frontmatter: [
        {
          kind: "conflict",
          base: remote.frontmatterRaw,
          local: "title: b\n",
          remote: "title: c\n",
        },
      ],
      local: { body: remote.body, frontmatterRaw: "title: b\n" },
      remote: { body: remote.body, frontmatterRaw: "title: c\n", revision: "rev-1" },
      bodyChoices: [],
      frontmatterChoices: [{ manual: "title: b\n" }],
      baseRevision: "rev-0",
    });

    const { host } = await openEditor({
      client,
      syncTimings: {
        localSaveDelayMs: 20,
        localSaveMaxWaitMs: 60,
        remoteSaveDelayMs: 60_000,
        backoffInitialMs: 60_000,
      },
    });
    await waitFor(
      () => host.querySelector('[aria-label="競合の解決"]') !== null,
      "conflict view open",
    );
    const resolveBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === "解決して保存",
    )!;
    await act(async () => resolveBtn.click());
    await waitFor(() => patchCalls.length === 1, "resolve PATCH in flight");
    await waitFor(
      () => storage.conflictDeleteResolvers.length >= 1,
      "conflict delete gated before non-409",
    );

    // Revert title back to remote ("c") while the resolve PATCH is in flight and its conflict delete is gated.
    const title = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="タイトル"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        title,
        "c",
      );
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Let the first conflict delete fail so pendingConflictRemainsRef stays true, then gate the retry inside non-409.
    storage.conflictDeleteFails = true;
    const firstResolve = storage.conflictDeleteResolvers.shift()!;
    await act(async () => {
      firstResolve();
      await wait(20);
    });
    storage.conflictDeleteFails = false;
    await act(async () => answerPatch(jsonErr(503, "UPSTREAM_UNAVAILABLE", "down")));
    await waitFor(
      () => storage.conflictDeleteResolvers.length >= 1,
      "conflict delete gated in non-409 path",
    );

    // Change title while the conflict delete is suspended and wait past localSaveDelayMs.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        title,
        "新しい文字",
      );
      title.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(50);
    });

    storage.gateConflictDelete = false;
    for (const resolve of storage.conflictDeleteResolvers.splice(0)) {
      resolve();
    }
    await act(() => wait(50));

    expect(storage.records.get("blog/a.md")?.frontmatterRaw).toContain("新しい文字");
    expect(storage.conflictRecords.get("blog/a.md")).toBeUndefined();
  });

  it("keeps edits typed while clearing a stale pending conflict on resume", async () => {
    storage.readRecords = true;
    storage.records.set("blog/a.md", {
      articleId: "blog/a.md",
      body: remote.body,
      frontmatterRaw: remote.frontmatterRaw,
      baseRevision: "rev-1",
      baseBody: remote.body,
      baseFrontmatterRaw: remote.frontmatterRaw,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    storage.conflictRecords.set("blog/a.md", {
      kind: "conflict",
      reason: "hunks",
      body: [{ kind: "conflict", base: "元\n", local: "古い\n", remote: remote.body }],
      frontmatter: [{ kind: "ok", text: remote.frontmatterRaw }],
      local: { body: "古い\n", frontmatterRaw: remote.frontmatterRaw },
      remote,
      bodyChoices: [],
      frontmatterChoices: [],
      baseRevision: "rev-0",
    });
    storage.gateConflictDelete = true;

    const { view } = await openEditor({
      syncTimings: { localSaveDelayMs: 20, localSaveMaxWaitMs: 60, remoteSaveDelayMs: 60_000 },
    });
    await waitFor(
      () => storage.conflictDeleteResolvers.length >= 1,
      "stale conflict delete gated on resume",
    );

    // Type while the stale conflict delete is suspended and wait past localSaveDelayMs.
    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "再開後に入力");
      await wait(50);
    });

    storage.gateConflictDelete = false;
    for (const resolve of storage.conflictDeleteResolvers.splice(0)) {
      resolve();
    }
    await act(() => wait(50));

    expect(storage.records.get("blog/a.md")?.body).toContain("再開後に入力");
    expect(storage.conflictRecords.get("blog/a.md")).toBeUndefined();
  });

  it("tracks remaining pending conflicts per article when switching articles during delete", async () => {
    storage.readRecords = true;
    const remoteB = { body: "B本文\n", frontmatterRaw: "title: b\n", revision: "rev-b1" };
    storage.records.set("blog/a.md", {
      articleId: "blog/a.md",
      body: remote.body,
      frontmatterRaw: remote.frontmatterRaw,
      baseRevision: "rev-1",
      baseBody: remote.body,
      baseFrontmatterRaw: remote.frontmatterRaw,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    storage.conflictRecords.set("blog/a.md", {
      kind: "conflict",
      reason: "hunks",
      body: [{ kind: "conflict", base: "元\n", local: "古いA\n", remote: remote.body }],
      frontmatter: [{ kind: "ok", text: remote.frontmatterRaw }],
      local: { body: "古いA\n", frontmatterRaw: remote.frontmatterRaw },
      remote,
      bodyChoices: [],
      frontmatterChoices: [],
      baseRevision: "rev-0",
    });
    storage.records.set("blog/b.md", {
      articleId: "blog/b.md",
      body: remoteB.body,
      frontmatterRaw: remoteB.frontmatterRaw,
      baseRevision: "rev-b1",
      baseBody: remoteB.body,
      baseFrontmatterRaw: remoteB.frontmatterRaw,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    storage.conflictRecords.set("blog/b.md", {
      kind: "conflict",
      reason: "hunks",
      body: [{ kind: "conflict", base: "元\n", local: "古いB\n", remote: remoteB.body }],
      frontmatter: [{ kind: "ok", text: remoteB.frontmatterRaw }],
      local: { body: "古いB\n", frontmatterRaw: remoteB.frontmatterRaw },
      remote: remoteB,
      bodyChoices: [],
      frontmatterChoices: [],
      baseRevision: "rev-b0",
    });
    storage.gateConflictDelete = true;

    const { host, container, slots } = createEditorHost();
    const root = createRoot(container);
    const handleRef = { current: null as AtomicCodeMirrorEditorHandle | null };
    const renderArticle = async (id: string, doc: typeof remote) => {
      await act(async () => {
        root.render(
          createElement(ArticleEditor, {
            articleId: id,
            articleType: "blog",
            remote: doc,
            editorHandleRef: handleRef,
            syncTimings: {
              localSaveDelayMs: 20,
              localSaveMaxWaitMs: 60,
              remoteSaveDelayMs: 60_000,
            },
            ...slots,
          }),
        );
      });
    };
    cleanups.push(() => {
      root.unmount();
      host.remove();
    });

    await renderArticle("blog/a.md", remote);
    await waitFor(
      () => storage.conflictDeleteResolvers.length >= 1,
      "article A conflict delete gated",
    );

    await renderArticle("blog/b.md", remoteB);
    await act(() => wait(50));

    storage.conflictDeleteFailKeys.add("blog/b.md");
    storage.gateConflictDelete = false;
    for (const resolve of storage.conflictDeleteResolvers.splice(0)) {
      resolve();
    }
    await act(() => wait(80));

    expect(storage.conflictRecords.has("blog/a.md")).toBe(false);
    expect(storage.records.has("blog/a.md")).toBe(false);
    expect(storage.conflictRecords.has("blog/b.md")).toBe(true);
    expect(storage.records.has("blog/b.md")).toBe(true);
  });

  it("keeps unsynced on resume when clearing a stale pending conflict fails", async () => {
    storage.readRecords = true;
    storage.records.set("blog/a.md", {
      articleId: "blog/a.md",
      body: remote.body,
      frontmatterRaw: remote.frontmatterRaw,
      baseRevision: "rev-1",
      baseBody: remote.body,
      baseFrontmatterRaw: remote.frontmatterRaw,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    storage.conflictRecords.set("blog/a.md", {
      kind: "conflict",
      reason: "hunks",
      body: [{ kind: "conflict", base: "元\n", local: "古い\n", remote: remote.body }],
      frontmatter: [{ kind: "ok", text: remote.frontmatterRaw }],
      local: { body: "古い\n", frontmatterRaw: remote.frontmatterRaw },
      remote,
      bodyChoices: [],
      frontmatterChoices: [],
      baseRevision: "rev-0",
    });
    storage.conflictDeleteFails = true;
    const onUnsyncedChange = vi.fn();

    const { host } = await openEditor({ onUnsyncedChange });
    await act(() => wait(50));

    expect(onUnsyncedChange).not.toHaveBeenCalledWith("blog/a.md", false);
    expect(host.querySelector("main [role=status]")?.textContent ?? host.textContent).toContain(
      "端末に保存済み・サーバー待ち",
    );
    expect(storage.conflictRecords.has("blog/a.md")).toBe(true);
    expect(storage.records.has("blog/a.md")).toBe(true);
  });

  it("keeps unsynced on applyRemoteUpdate when pending conflict clear fails and clears once it succeeds", async () => {
    storage.readRecords = true;
    storage.records.set("blog/a.md", {
      articleId: "blog/a.md",
      body: remote.body,
      frontmatterRaw: remote.frontmatterRaw,
      baseRevision: "rev-1",
      baseBody: remote.body,
      baseFrontmatterRaw: remote.frontmatterRaw,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    storage.conflictRecords.set("blog/a.md", {
      kind: "conflict",
      reason: "hunks",
      body: [{ kind: "conflict", base: "元\n", local: "古い\n", remote: remote.body }],
      frontmatter: [{ kind: "ok", text: remote.frontmatterRaw }],
      local: { body: "古い\n", frontmatterRaw: remote.frontmatterRaw },
      remote,
      bodyChoices: [],
      frontmatterChoices: [],
      baseRevision: "rev-0",
    });
    storage.conflictDeleteFails = true;
    const onUnsyncedChange = vi.fn();

    const { host, container, slots } = createEditorHost();
    const root = createRoot(container);
    const handleRef = { current: null as AtomicCodeMirrorEditorHandle | null };
    const renderRemote = async (revision: string) => {
      await act(async () => {
        root.render(
          createElement(ArticleEditor, {
            articleId: "blog/a.md",
            articleType: "blog",
            remote: { ...remote, revision },
            editorHandleRef: handleRef,
            onUnsyncedChange,
            syncTimings: {
              localSaveDelayMs: 20,
              localSaveMaxWaitMs: 60,
              remoteSaveDelayMs: 60_000,
            },
            ...slots,
          }),
        );
      });
    };
    cleanups.push(() => {
      root.unmount();
      host.remove();
    });

    await renderRemote("rev-1");
    await act(() => wait(50));
    onUnsyncedChange.mockClear();

    await renderRemote("rev-2");
    await act(() => wait(50));

    expect(onUnsyncedChange).not.toHaveBeenCalledWith("blog/a.md", false);
    expect(host.textContent).toContain("端末に保存済み・サーバー待ち");
    expect(storage.conflictRecords.has("blog/a.md")).toBe(true);
    expect(storage.records.has("blog/a.md")).toBe(true);

    storage.conflictDeleteFails = false;
    await renderRemote("rev-3");
    await waitFor(
      () => onUnsyncedChange.mock.calls.some((c) => c[0] === "blog/a.md" && c[1] === false),
      "unsynced cleared once conflict delete succeeds",
    );

    expect(storage.conflictRecords.has("blog/a.md")).toBe(false);
    expect(storage.records.has("blog/a.md")).toBe(false);
    expect(host.textContent).not.toContain("端末に保存済み・サーバー待ち");
  });
});
