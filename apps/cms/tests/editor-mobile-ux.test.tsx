// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { MarkdownToolbar } from "@/components/markdown-toolbar";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import {
  createFakeClient,
  FAST_TIMINGS,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
} from "./editor-harness";
import { wait } from "./test-utils";

const originalMatchMedia = window.matchMedia;
let screenWide = false;
let coarsePointer = false;

beforeEach(() => {
  screenWide = false;
  coarsePointer = false;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width")
      ? screenWide
      : query.includes("pointer: coarse")
        ? coarsePointer
        : false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
});

function buttonByText(scope: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent === text,
  );
}

async function clickButton(button: HTMLElement | undefined) {
  expect(button).toBeDefined();
  await act(async () => {
    button?.click();
    await wait(30);
  });
}

async function mountPublishedEditor(id: string) {
  await clearUnsyncedChange(id).catch(() => {});
  const { client } = createFakeClient(async () => jsonOk(makeDoc({ id, revision: "rev-2" })));
  const remote = makeDoc({
    id,
    status: "published",
    hasDraft: true,
    onMain: true,
    revision: "rev-1",
    frontmatterRaw: "title: 公開中の記事\nslug: mobile-topbar\npublishedOnce: true\n",
  });
  return mountEditor({
    articleId: id,
    articleType: "blog",
    remote,
    hasDraft: true,
    articleStatus: "published",
    onMain: true,
    isPublishedOnMain: true,
    client,
    syncTimings: FAST_TIMINGS,
  });
}

describe("editor top bar on a narrow screen (ADR-086 Decision 6)", () => {
  it("keeps publish, unpublish, delete and discard behind the その他 menu", async () => {
    const { host } = await mountPublishedEditor("blog/mobile-ux-topbar.md");

    const summary = Array.from(host.querySelectorAll("summary")).find(
      (element) => element.textContent === "その他",
    );
    expect(summary).toBeDefined();
    const details = summary?.closest("details");
    expect(details?.open).toBe(false);

    const grouped = Array.from(details?.querySelectorAll("button") ?? []).map(
      (button) => button.textContent,
    );
    expect(grouped).toContain("下書きを破棄");
    expect(grouped).toContain("更新を公開");
    expect(grouped).toContain("非公開にする");
    expect(grouped).toContain("削除");

    // Daily actions stay in the toolbar row, outside the menu.
    expect(buttonByText(host, "保存")?.closest("details")).toBeNull();
    expect(buttonByText(host, "複製")?.closest("details")).toBeNull();

    // The save-status badge lives in its own row, so its text changing
    // cannot reflow the buttons above it.
    const saveButton = buttonByText(host, "保存");
    const badge = Array.from(host.querySelectorAll('[role="status"]')).find((element) =>
      element.textContent?.includes("GitHub と一致"),
    );
    expect(badge).toBeDefined();
    expect(saveButton?.parentElement?.contains(badge ?? null)).toBe(false);

    await clickButton(summary ?? undefined);

    expect(details?.open).toBe(true);
  });
});

describe("phone Markdown toolbar", () => {
  it("wraps instead of hiding buttons off-screen, and labels every icon button", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(MarkdownToolbar, {
          editorHandleRef: { current: null },
          onImagesSelected: () => {},
          onVideosSelected: () => {},
        }),
      );
    });

    const toolbar = host.querySelector<HTMLElement>('[role="toolbar"]');
    expect(toolbar?.className).toContain("flex-wrap");
    expect(toolbar?.className).not.toContain("overflow-x-auto");

    const labels = Array.from(toolbar?.querySelectorAll("button") ?? []).map((button) => {
      expect(button.getAttribute("aria-label")).toBeTruthy();
      expect(button.getAttribute("title")).toBe(button.getAttribute("aria-label"));
      return button.getAttribute("aria-label");
    });
    expect(labels).toContain("見出し");
    expect(labels).toContain("記事を参照");
    expect(labels).toContain("画像を挿入");
    expect(labels).toContain("動画を挿入");

    await act(async () => root.unmount());
    host.remove();
  });
});

describe("focus handoff around the side sheet and history", () => {
  it("returns focus to the editor when the phone sheet closes", async () => {
    const { host, view } = await mountPublishedEditor("blog/mobile-ux-sheet.md");
    await clickButton(buttonByText(host, "記事情報"));

    const dialog = host.querySelector<HTMLDialogElement>('dialog[aria-label="記事情報"]');
    expect(dialog?.open).toBe(true);

    await clickButton(
      host.querySelector<HTMLButtonElement>('button[aria-label="記事情報を閉じる"]') ?? undefined,
    );

    expect(dialog?.open).toBe(false);
    expect(view.hasFocus).toBe(true);
  });

  it("focuses the history view on open and the editor again on close", async () => {
    screenWide = true;
    const id = "blog/mobile-ux-history.md";
    await clearUnsyncedChange(id).catch(() => {});
    const { client } = createFakeClient(
      async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"),
      undefined,
      undefined,
      undefined,
      async () => jsonOk([]),
    );
    const { host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      hasDraft: true,
      client,
      syncTimings: FAST_TIMINGS,
    });

    // The desktop pane may start closed from an earlier choice; open it.
    const pane = host.querySelector<HTMLElement>('aside[aria-label="記事情報"]');
    if (pane?.hidden) {
      await clickButton(buttonByText(host, "記事情報"));
    }
    await clickButton(buttonByText(host, "変更履歴"));

    const focused = document.activeElement as HTMLElement | null;
    expect(focused?.tabIndex).toBe(-1);
    expect(host.contains(focused)).toBe(true);
    expect(focused?.textContent).toContain("変更履歴");

    await clickButton(buttonByText(host, "編集に戻る"));

    expect(view.hasFocus).toBe(true);
  });

  it("jumps to a heading without focusing the editor on a coarse pointer", async () => {
    coarsePointer = true;
    const { host, view } = await mountPublishedEditor("blog/mobile-ux-outline-coarse.md");
    await clickButton(buttonByText(host, "記事情報"));
    await clickButton(buttonByText(host, "アウトライン"));
    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
    });

    await clickButton(buttonByText(host, "見出し"));

    const dialog = host.querySelector<HTMLDialogElement>('dialog[aria-label="記事情報"]');
    expect(dialog?.open).toBe(false);
    expect(view.state.selection.main.head).toBe(0);
    expect(view.hasFocus).toBe(false);
  });

  it("jumps to a heading and focuses the editor on a fine pointer", async () => {
    const { host, view } = await mountPublishedEditor("blog/mobile-ux-outline-fine.md");
    await clickButton(buttonByText(host, "記事情報"));
    await clickButton(buttonByText(host, "アウトライン"));
    await act(async () => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
    });

    await clickButton(buttonByText(host, "見出し"));

    expect(view.state.selection.main.head).toBe(0);
    expect(view.hasFocus).toBe(true);
  });
});

describe("selected side tab", () => {
  it("marks the chosen tab with weight and underline, not colour alone", async () => {
    const { host } = await mountPublishedEditor("blog/mobile-ux-sidetab.md");

    expect(buttonByText(host, "Frontmatter")?.className).toContain("font-bold");
    expect(buttonByText(host, "Frontmatter")?.className).toContain("underline");
    expect(buttonByText(host, "アウトライン")?.className).not.toContain("font-bold");

    await clickButton(buttonByText(host, "アウトライン"));

    expect(buttonByText(host, "アウトライン")?.className).toContain("font-bold");
    expect(buttonByText(host, "アウトライン")?.className).toContain("underline");
    expect(buttonByText(host, "Frontmatter")?.className).not.toContain("font-bold");
  });
});

describe("Frontmatter guidance from the editor", () => {
  it("opens the panel on the blocking field when a manual save is refused", async () => {
    screenWide = true;
    const id = "blog/mobile-ux-invalid.md";
    await clearUnsyncedChange(id).catch(() => {});
    const { client } = createFakeClient(async () =>
      expect.unreachable("a refused save must not reach the API"),
    );
    const frontmatterRaw = "title: 記事\nslug: mobile-ux-invalid\ncategory: diary\n";
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id, frontmatterRaw }),
      hasDraft: true,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await clickButton(buttonByText(host, "保存"));
    await act(async () => {
      await wait(50);
    });

    expect(host.textContent).toContain("記事情報で修正");
    expect(document.activeElement?.id).toBe("frontmatter-category");

    // The status-row button offers the same jump after focus has moved on.
    (document.activeElement as HTMLElement)?.blur();
    await clickButton(buttonByText(host, "記事情報で修正"));
    expect(document.activeElement?.id).toBe("frontmatter-category");
  });
});
