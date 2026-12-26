// @vitest-environment happy-dom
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

// Real IndexedDB cannot be made to fail on demand, so the storage layer is
// replaced to reproduce private windows (read rejected) and full quota (write rejected).
const storage = vi.hoisted(() => ({
  readFails: false,
  writeFails: false,
  deleteFails: false,
  gateDelete: false,
  deleteResolvers: [] as Array<() => void>,
  deleteCalls: 0,
  records: new Map<string, UnsyncedChange>(),
  written: [] as UnsyncedChange[],
}));

vi.mock("idb-keyval", () => ({
  createStore: () => ({}),
  get: async () => {
    if (storage.readFails) {
      throw new Error("IndexedDB is blocked");
    }
    return undefined;
  },
  set: async (key: string, value: UnsyncedChange) => {
    if (storage.writeFails) {
      throw new Error("QuotaExceededError");
    }
    storage.written.push(value);
    storage.records.set(key, value);
  },
  del: async (key: string) => {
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
  storage.writeFails = false;
  storage.deleteFails = false;
  storage.gateDelete = false;
  for (const resolve of storage.deleteResolvers.splice(0)) {
    resolve();
  }
  storage.deleteCalls = 0;
  storage.records.clear();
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

    // Before the device write lands, the status says so, and it is a live region.
    // The badge also carries the short form below lg (ADR-087), so the
    // announced long form is contained rather than the whole text.
    expect(statusText()).toContain("端末に未保存");
    expect(host.querySelector('[aria-live="polite"]')?.getAttribute("role")).toBe("status");

    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));
    expect(statusText()).toContain("端末に保存済み・GitHub 待ち");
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

    // beforeunload is registered only for the failure window (ADR-086 Decision 3).
    const blocked = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(blocked);
    expect(blocked.defaultPrevented).toBe(true);

    // The copy button hands over the whole article, frontmatter included.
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

    // Once a save lands, the leave guard comes off again.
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

    // Approving arms the confirmation so the navigation's beforeunload does
    // not ask again — but only if the page actually starts unloading. This
    // dispatched click goes nowhere, so after a tick the flag rolls back and
    // a real close asks again.
    confirm.mockImplementation(() => true);
    await act(async () => {
      link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      await wait(10);
    });
    expect(confirm).toHaveBeenCalledTimes(2);
    const blockedAgain = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(blockedAgain);
    expect(blockedAgain.defaultPrevented).toBe(true);

    // When pagehide follows the approval before the rollback tick, the flag
    // is kept and the following beforeunload consumes it without asking.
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

    // A plain click on the same link still asks.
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
    // Consume the leave confirmation the reload path set.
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
    // Consume the leave confirmation the reload path set.
    window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  });

  it("confirms before re-login reload when a yielded tab still holds unsaved input", async () => {
    const reload = vi.fn();
    Object.defineProperty(window.location, "reload", {
      configurable: true,
      value: reload,
    });
    const confirm = vi.fn(() => false);
    Object.assign(window, { confirm });
    const { view, host, handle } = await openEditor({ syncPausedReason: "auth" });
    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    // Typed but not yet flushed (the 500ms device-save delay), then a lower-id
    // tab picks the article up: this tab yields, read-only, input on screen.
    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "譲る前の入力");
    });
    await act(async () => {
      // A space sorts before any UUID tab id, so this tab yields.
      otherTab.postMessage({ type: "local-edit", tabId: " owner-tab", articleId: "blog/a.md" });
      await wait(30);
    });
    expect(view.state.readOnly).toBe(true);
    expect(handle.getMarkdown()).toBe(`${remote.body}譲る前の入力`);
    expect(alertText(host)).toContain("このタブの入力はまだ保存されていません");

    const reloginButton = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("再ログインする"),
    );
    expect(reloginButton).toBeDefined();

    // The read-only tab's flush writes nothing, so the input must not be
    // treated as saved: declining the confirmation keeps the page.
    await act(async () => {
      reloginButton?.click();
      await wait(20);
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(handle.getMarkdown()).toBe(`${remote.body}譲る前の入力`);

    confirm.mockImplementation(() => true);
    await act(async () => {
      reloginButton?.click();
      await wait(20);
    });
    expect(reload).toHaveBeenCalledTimes(1);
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

    // Hold the IndexedDB delete that follows the successful remote save, then
    // type more: the newer text must land after the delete, not be erased by it.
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

    expect(host.textContent).not.toContain("GitHub と一致");
    expect(onUnsyncedChange.mock.calls.some(([, value]) => value === false)).toBe(false);
  });

  it("guards leaving while a yielded tab holds input only in memory", async () => {
    const onStorageSaveProblemChange = vi.fn();
    const { view, host, handle } = await openEditor({
      backlinks: {
        articles: [{ id: "blog/other.md", title: "別記事" } as never],
        failed: false,
      },
      onStorageSaveProblemChange,
    });
    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "譲る前の入力");
    });
    await act(async () => {
      otherTab.postMessage({ type: "local-edit", tabId: "\u0000-owner", articleId: "blog/a.md" });
      await wait(30);
    });
    await waitFor(
      () => alertText(host).includes("このタブの入力はまだ保存されていません"),
      "yielded input banner",
    );

    // The in-app guard and beforeunload both apply to memory-only input.
    expect(onStorageSaveProblemChange.mock.calls.at(-1)).toEqual([true]);
    const blocked = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(blocked);
    expect(blocked.defaultPrevented).toBe(true);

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

    // The lock lifting resumes the ordinary save flow, and the guard lifts too.
    await act(async () => {
      otherTab.postMessage({ type: "cleared", tabId: "\u0000-owner", articleId: "blog/a.md" });
    });
    await waitFor(
      () => storage.written.some((change) => change.body === `${remote.body}譲る前の入力`),
      "yielded input to be flushed after the lock lifts",
    );
    expect(handle.getMarkdown()).toBe(`${remote.body}譲る前の入力`);
    await act(() => wait(30));
    const allowed = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(allowed);
    expect(allowed.defaultPrevented).toBe(false);
    expect(onStorageSaveProblemChange.mock.calls.at(-1)).toEqual([false]);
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
    await waitFor(() => host.textContent.includes("GitHub と一致"), "remote save to land");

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

    expect(host.textContent).toContain("GitHub と一致");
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

    expect(host.textContent).toContain("GitHub と一致");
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

    // Nothing was discarded: the record, the screen text and the unsynced
    // state all survive, with the save problem named instead.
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
    // The delete failed, so the danger is not gone yet: the warning stays.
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
    expect(host.textContent).toContain("端末に保存済み・GitHub 待ち");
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
    await waitFor(() => host.textContent.includes("GitHub と一致"), "remote save to land");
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
});
