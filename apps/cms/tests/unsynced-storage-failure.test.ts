// @vitest-environment happy-dom
import type { AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ArticleEditor, LOCAL_SAVE_DELAY_MS } from "@/components/article-editor";
import type { UnsyncedChange } from "@/lib/unsynced-changes";
import { wait } from "./test-utils";
import { typeText } from "./type-text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Real IndexedDB cannot be made to fail on demand, so the storage layer is
// replaced to reproduce private windows (read rejected) and full quota (write rejected).
const storage = vi.hoisted(() => ({
  readFails: false,
  writeFails: false,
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
  set: async (_key: string, value: UnsyncedChange) => {
    if (storage.writeFails) {
      throw new Error("QuotaExceededError");
    }
    storage.written.push(value);
  },
  del: async () => {},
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
  storage.written = [];
});

type EditorExtraProps = Pick<Parameters<typeof ArticleEditor>[0], "syncPausedReason" | "backlinks">;

async function openEditor(extraProps: EditorExtraProps = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const handleRef = { current: null as AtomicCodeMirrorEditorHandle | null };

  await act(async () => {
    root.render(
      createElement(ArticleEditor, {
        articleId: "blog/a.md",
        articleType: "blog",
        remote,
        editorHandleRef: handleRef,
        ...extraProps,
      }),
    );
  });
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
  return { handle, view, host };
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

  it("warns about a failed save and saves the same text on the next attempt", async () => {
    storage.writeFails = true;
    const { view, host } = await openEditor();

    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      typeText(view, "追記");
    });
    await act(() => wait(LOCAL_SAVE_DELAY_MS + 100));

    expect(alertText(host)).toContain("端末に保存できませんでした");
    expect(storage.written).toEqual([]);

    storage.writeFails = false;
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
      await wait(20);
    });

    expect(storage.written.at(-1)?.body).toBe(`${remote.body}追記`);
    expect(alertText(host)).not.toContain("端末に保存できませんでした");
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
});
