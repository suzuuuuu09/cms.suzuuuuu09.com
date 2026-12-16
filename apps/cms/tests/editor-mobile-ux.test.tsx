// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { createCmsRpcClient } from "@cms/api-contract/client";
import { CMS_API_VERSION, DEFAULT_CMS_SETTINGS } from "@cms/api-contract/schemas";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { MarkdownToolbar } from "@/components/markdown-toolbar";
import EditPage from "@/pages/edit";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import {
  cleanups,
  createFakeClient,
  FAST_TIMINGS,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
  typeAtEnd,
} from "./editor-harness";
import { wait, waitFor } from "./test-utils";

const originalMatchMedia = window.matchMedia;
let screenWide = false;
let coarsePointer = false;
const mediaQueryEntries: Array<{
  query: string;
  listeners: Set<(event: MediaQueryListEvent) => void>;
}> = [];

beforeEach(() => {
  screenWide = false;
  coarsePointer = false;
  mediaQueryEntries.length = 0;
  window.matchMedia = ((query: string) => {
    const entry = {
      query,
      listeners: new Set<(event: MediaQueryListEvent) => void>(),
    };
    mediaQueryEntries.push(entry);
    return {
      get matches() {
        return query.includes("min-width")
          ? screenWide
          : query.includes("pointer: coarse")
            ? coarsePointer
            : false;
      },
      media: query,
      onchange: null,
      addEventListener(_type: string, callback: (event: MediaQueryListEvent) => void) {
        entry.listeners.add(callback);
      },
      removeEventListener(_type: string, callback: (event: MediaQueryListEvent) => void) {
        entry.listeners.delete(callback);
      },
      dispatchEvent() {
        return false;
      },
    };
  }) as unknown as typeof window.matchMedia;
});

// Fires the width-query listeners, as a rotation/resize that crosses a
// breakpoint would. Other queries (CodeMirror's, for example) are left
// alone: their listeners expect events shaped for them.
function fireMediaChange() {
  for (const entry of mediaQueryEntries) {
    if (!entry.query.includes("min-width")) {
      continue;
    }
    const event = {
      type: "change",
      matches: screenWide,
      media: entry.query,
    } as MediaQueryListEvent;
    for (const listener of entry.listeners) {
      listener(event);
    }
  }
}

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

async function mountPublishedEditor(
  id: string,
  slots: { statusSlot: HTMLElement; menuSlot: HTMLElement } = createHeaderSlots(),
) {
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
  const mounted = await mountEditor({
    articleId: id,
    articleType: "blog",
    remote,
    hasDraft: true,
    articleStatus: "published",
    onMain: true,
    isPublishedOnMain: true,
    client,
    syncTimings: FAST_TIMINGS,
    statusSlot: slots.statusSlot,
    menuSlot: slots.menuSlot,
  });
  return { ...mounted, statusSlot: slots.statusSlot, menuSlot: slots.menuSlot };
}

// The slots edit.tsx renders into its header (ADR-090): standalone elements
// the editor portals into, removed with the rest of the test's DOM.
function createHeaderSlots() {
  const statusSlot = document.createElement("div");
  const menuSlot = document.createElement("div");
  document.body.append(statusSlot, menuSlot);
  cleanups.push(() => {
    statusSlot.remove();
    menuSlot.remove();
  });
  return { statusSlot, menuSlot };
}

function statusSaveButton(statusSlot: HTMLElement): HTMLButtonElement | undefined {
  return [...statusSlot.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    button.getAttribute("aria-label")?.startsWith("今すぐ GitHub に保存"),
  );
}

// On a phone the side sheet opens from the "…" menu in the header slot
// (ADR-090 Decision 3), not from a button in the editor's own row.
async function openPhoneArticleInfo(menuSlot: HTMLElement) {
  await clickButton(menuSlot.querySelector<HTMLElement>("summary") ?? undefined);
  await clickButton(buttonByText(menuSlot, "記事情報"));
}

describe("editor top bar on a narrow screen (ADR-086 Decision 6)", () => {
  it("keeps duplicate, publish, unpublish, delete and discard behind the その他 menu", async () => {
    const { host, statusSlot, menuSlot } = await mountPublishedEditor("blog/mobile-ux-topbar.md");

    const summary = Array.from(menuSlot.querySelectorAll("summary")).find(
      (element) => element.textContent === "その他",
    );
    expect(summary).toBeDefined();
    expect(summary?.getAttribute("aria-label")).toBe("その他の操作");
    const details = summary?.closest("details");
    expect(details?.open).toBe(false);

    const grouped = Array.from(details?.querySelectorAll("button") ?? []).map(
      (button) => button.textContent,
    );
    expect(grouped).toContain("複製");
    expect(grouped).toContain("下書きを破棄");
    expect(grouped).toContain("更新を公開");
    expect(grouped).toContain("非公開にする");
    expect(grouped).toContain("削除");
    // Duplicating is not a daily action, so it shares the menu, listed
    // before publishing; discarding the draft stays last, so the
    // destructive action is not the first tap target.
    expect(grouped.indexOf("複製")).toBeLessThan(grouped.indexOf("更新を公開"));
    expect(grouped.indexOf("下書きを破棄")).toBeGreaterThan(grouped.indexOf("更新を公開"));

    // ADR-090: the editor's own top row is gone on a phone — no 保存 button,
    // and 複製 lives only inside the header's "…" menu.
    expect(buttonByText(host, "保存")).toBeUndefined();
    expect(buttonByText(menuSlot, "複製")?.closest("details")).not.toBeNull();

    // The synced status is a plain rounded badge in the header slot.
    const badge = statusSlot.querySelector('[role="status"]');
    expect(badge?.textContent).toContain("GitHub と一致");
    expect(badge?.className).toContain("rounded-full");
    expect(statusSlot.querySelector("button")).toBeNull();

    await clickButton(summary ?? undefined);

    expect(details?.open).toBe(true);
  });

  it("closes on an outside tap, on Esc (back to the summary), and when a dialog starts", async () => {
    const { host, menuSlot } = await mountPublishedEditor("blog/mobile-ux-menu-close.md");
    const summary = Array.from(menuSlot.querySelectorAll("summary")).find(
      (element) => element.textContent === "その他",
    );
    const details = summary?.closest("details");
    expect(details).toBeDefined();

    await clickButton(summary ?? undefined);
    expect(details?.open).toBe(true);

    // A pointerdown on the body, outside the menu, closes it.
    await act(async () => {
      host.querySelector(".cm-editor")?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      await wait(20);
    });
    expect(details?.open).toBe(false);

    // Esc closes it and returns focus to the summary.
    await clickButton(summary ?? undefined);
    expect(details?.open).toBe(true);
    await act(async () => {
      summary?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await wait(20);
    });
    expect(details?.open).toBe(false);
    expect(document.activeElement).toBe(summary);

    // Starting the publish dialog keeps the menu open under it: a closed
    // <details> would stop rendering the dialog inside it (Chromium).
    await clickButton(summary ?? undefined);
    await clickButton(buttonByText(details as HTMLElement, "更新を公開"));
    expect(details?.open).toBe(true);
    // The open one is the publish dialog, not the (closed) duplicate
    // dialog that now precedes it in the menu.
    const dialog = details?.querySelector<HTMLDialogElement>("dialog[open]");
    expect(dialog?.open).toBe(true);

    // A pointerdown inside the open dialog does not close the dialog.
    await act(async () => {
      dialog?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      await wait(20);
    });
    expect(dialog?.open).toBe(true);

    // Cancelling the dialog closes the menu and returns focus to the summary.
    const cancel = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "キャンセル",
    );
    await clickButton(cancel);
    expect(dialog?.open).toBe(false);
    expect(details?.open).toBe(false);
    expect(document.activeElement).toBe(summary);
  });

  it("puts the desktop bar in the page header's one quiet row too (ADR-100)", async () => {
    screenWide = true;
    const { host, statusSlot, menuSlot } = await mountPublishedEditor("blog/mobile-ux-pc-row.md");

    // The status is quiet text in the header, and there is no 保存 button:
    // autosave runs, and the status itself pushes while a change waits.
    const status = statusSlot.querySelector('[role="status"]');
    expect(status?.textContent).toContain("GitHub と一致");
    expect(buttonByText(host, "保存")).toBeUndefined();

    // 公開 and 記事情報 sit in the row itself, outside the "…" menu.
    const details = menuSlot.querySelector("details");
    expect(details).not.toBeNull();
    const publishTrigger = buttonByText(menuSlot, "更新を公開");
    expect(publishTrigger).toBeDefined();
    expect(details?.contains(publishTrigger ?? null)).toBe(false);
    const articleInfo = buttonByText(menuSlot, "記事情報");
    expect(articleInfo).toBeDefined();
    expect(details?.contains(articleInfo ?? null)).toBe(false);
    expect(articleInfo?.getAttribute("aria-expanded")).toBe("false");

    // The rarer actions, and image/video upload, stay behind "…".
    const grouped = Array.from(details?.querySelectorAll("button") ?? []).map(
      (button) => button.textContent,
    );
    expect(grouped).toEqual(
      expect.arrayContaining([
        "画像をアップロード",
        "動画をアップロード",
        "複製",
        "非公開にする",
        "削除",
        "下書きを破棄",
      ]),
    );
    expect(grouped).not.toContain("更新を公開");
    expect(grouped).not.toContain("記事情報");
    expect(details?.open).toBe(false);
    await clickButton(details?.querySelector("summary") ?? undefined);
    expect(details?.open).toBe(true);
  });

  it("hides the top image/video buttons below lg and gives the badge short and long forms", async () => {
    const { host, statusSlot } = await mountPublishedEditor("blog/mobile-ux-compact-topbar.md");

    // ADR-087/090: image/video live only in the keyboard toolbar below lg,
    // and the editor's top row (保存 included) is not rendered there at all.
    // (The side sheet's own 画像 tab is a different button and stays.)
    expect(host.querySelector('button[aria-label="画像をアップロード"]')).toBeNull();
    expect(host.querySelector('button[aria-label="動画をアップロード"]')).toBeNull();
    expect(buttonByText(host, "保存")).toBeUndefined();

    const badges = Array.from(statusSlot.querySelectorAll('[role="status"]')).filter((element) =>
      element.textContent?.includes("GitHub と一致"),
    );
    expect(badges).toHaveLength(1);
    const badge = badges[0];

    expect(badge?.getAttribute("aria-live")).toBe("polite");
    // Only the phone's short form carries the long text as a tooltip; the PC
    // badge already shows it (ADR-087 leaves the PC look unchanged).
    expect(badge?.getAttribute("title")).toBeNull();

    const forms = Array.from(badge?.querySelectorAll("span") ?? []);
    // Short form shown below lg, long form shown at lg, and the long form
    // kept sr-only below lg so announcements still carry the details.
    expect(
      forms.some(
        (span) =>
          span.textContent === "一致" &&
          span.className.includes("lg:hidden") &&
          span.getAttribute("title")?.includes("GitHub と一致"),
      ),
    ).toBe(true);
    expect(
      forms.some(
        (span) =>
          span.className.includes("hidden") &&
          span.className.includes("lg:inline") &&
          span.textContent?.includes("GitHub と一致"),
      ),
    ).toBe(true);
    expect(
      forms.some(
        (span) => span.className.includes("sr-only") && span.textContent?.includes("GitHub と一致"),
      ),
    ).toBe(true);
  });

  it("colours the status dot for the synced state (ADR-088)", async () => {
    const { statusSlot } = await mountPublishedEditor("blog/mobile-ux-status-dot.md");

    const badge = Array.from(statusSlot.querySelectorAll('[role="status"]')).find((element) =>
      element.textContent?.includes("GitHub と一致"),
    );
    expect(badge).toBeDefined();

    // The dot sits inside an aria-hidden 8px box that also carries the
    // matched-state pulse ring.
    const dot = Array.from(badge?.querySelectorAll("span") ?? []).find((span) =>
      span.className.includes("bg-success"),
    );
    expect(dot?.closest("[aria-hidden='true']")).not.toBeNull();
    expect(dot?.parentElement?.className).toContain("h-2");
    expect(dot?.parentElement?.className).toContain("w-2");
    expect(dot?.className).toContain("rounded-full");
  });
});

describe("phone header slots (ADR-090 Decisions 1-3)", () => {
  it("status is a save button only while an unsynced change can be pushed, and pressing it saves", async () => {
    const id = "blog/mobile-ux-phone-status.md";
    await clearUnsyncedChange(id).catch(() => {});
    const slots = createHeaderSlots();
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
      remote: makeDoc({ id, body: "# 見出し\n\n本文\n", revision: "rev-1" }),
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 10_000 },
      statusSlot: slots.statusSlot,
      menuSlot: slots.menuSlot,
    });

    // Synced with GitHub: the status is a plain badge, not a button, and the
    // editor's own top row (保存・その他) is not rendered at all.
    await waitFor(
      () => slots.statusSlot.textContent?.includes("GitHub と一致") ?? false,
      "synced status in the header slot",
    );
    expect(statusSaveButton(slots.statusSlot)).toBeUndefined();
    expect(slots.statusSlot.querySelector('[role="status"]')?.textContent).toContain(
      "GitHub と一致",
    );
    expect(buttonByText(host, "保存")).toBeUndefined();
    expect(host.querySelector("summary")).toBeNull();

    // An unsynced edit turns the status itself into the save button.
    await typeAtEnd(view, "追記");
    await waitFor(
      () =>
        statusSaveButton(slots.statusSlot)?.getAttribute("aria-label") ===
        "今すぐ GitHub に保存（状態：端末に保存済み・GitHub 待ち）",
      "save status button",
    );
    const button = statusSaveButton(slots.statusSlot);
    expect(button?.querySelector("svg")).not.toBeNull();
    // The live region wraps the button; the button itself is not one.
    expect(button?.closest('[role="status"]')).not.toBeNull();
    expect(button?.hasAttribute("role")).toBe(false);

    await clickButton(button);
    await waitFor(() => patchCalls.length === 1, "manual save from the status button");
    expect(patchCalls[0]?.body).toContain("追記");
  });

  it("the ⋯ menu lists article info, count, duplicate, then the publication actions across rules", async () => {
    const slots = createHeaderSlots();
    const { host } = await mountPublishedEditor("blog/mobile-ux-phone-menu.md", slots);

    // The editor's own top row stays out of the phone layout entirely.
    expect(buttonByText(host, "保存")).toBeUndefined();
    expect(buttonByText(host, "記事情報")).toBeUndefined();
    // The toolbar's editing group wraps the editor cell only, not this row.
    expect(host.querySelector('[role="toolbar"]')?.parentElement?.className).toContain(
      "group/editing",
    );

    const summary = slots.menuSlot.querySelector<HTMLElement>("summary");
    expect(summary?.getAttribute("aria-label")).toBe("その他の操作");
    expect(summary?.textContent).toBe("その他");
    expect(summary?.querySelector(".sr-only")?.textContent).toBe("その他");
    expect(summary?.querySelector("svg")).not.toBeNull();
    const details = summary?.closest("details");
    expect(details?.open).toBe(false);

    await clickButton(summary ?? undefined);
    expect(details?.open).toBe(true);

    const box = details?.querySelector("div");
    const sequence = Array.from(box?.children ?? []).map((child) => {
      if (child.tagName === "HR") {
        return "区切り";
      }
      if (child.querySelector('[aria-label="文字数"]')) {
        return "字数";
      }
      return child.tagName === "BUTTON"
        ? child.textContent
        : child.querySelector("button")?.textContent;
    });
    expect(sequence).toEqual([
      "記事情報",
      "字数",
      "区切り",
      "複製",
      "区切り",
      "更新を公開",
      "非公開にする",
      "削除",
      "下書きを破棄",
    ]);
    // Menu rows run the full width of the menu, left-aligned.
    const infoButton = Array.from(box?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "記事情報",
    );
    expect(infoButton?.className).toContain("w-full");
    expect(infoButton?.className).toContain("justify-start");
    const duplicateWrapper = Array.from(box?.children ?? []).find(
      (child) => child.querySelector("button")?.textContent === "複製",
    );
    expect(duplicateWrapper?.className).toContain("[&>button]:w-full");
    expect(duplicateWrapper?.className).toContain("[&>button]:justify-start");
  });

  it("edit page: the phone header is one row and settings/theme live only in the drawer", async () => {
    const id = "blog/mobile-ux-phone-page.md";
    await clearUnsyncedChange(id).catch(() => {});
    const doc = makeDoc({ id, title: "スマホの記事", revision: "rev-1" });
    const { body: _body, frontmatterRaw: _frontmatterRaw, ref: _ref, ...summary } = doc;
    const pageOk = (data: unknown) =>
      new Response(JSON.stringify({ data, meta: { total: 1, nextCursor: null } }), {
        status: 200,
        headers: { "content-type": "application/json", "x-cms-api-version": CMS_API_VERSION },
      });
    const ok = (data: unknown) =>
      new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { "content-type": "application/json", "x-cms-api-version": CMS_API_VERSION },
      });
    const client = createCmsRpcClient("http://cms.local", {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        const method = init?.method ?? "GET";
        if (url.pathname === "/api/articles" && method === "GET") {
          return pageOk([summary]);
        }
        if (url.pathname === "/api/articles/sync-state" && method === "GET") {
          return ok({ mainVersion: "main-v1", drafts: { [id]: doc.revision } });
        }
        if (url.pathname === "/api/articles/item" && method === "GET") {
          return ok(doc);
        }
        if (url.pathname === "/api/articles/item" && method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return ok({ ...doc, body: String(body.body ?? doc.body), revision: "rev-2" });
        }
        if (url.pathname === "/api/articles/backlinks" && method === "GET") {
          return ok([]);
        }
        if (url.pathname === "/api/settings" && method === "GET") {
          return ok({ revision: "settings-rev-1", settings: DEFAULT_CMS_SETTINGS });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      },
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(EditPage, {
          client,
          initialArticleId: id,
          pollIntervalMs: 60_000,
          syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 10_000 },
        }),
      );
    });
    cleanups.push(async () => {
      await act(async () => root.unmount());
      host.remove();
      await wait(20);
    });
    await waitFor(
      () => host.querySelector("header summary") !== null,
      "phone menu in the page header",
    );

    const header = host.querySelector("header");
    expect(header?.querySelector('[role="status"]')?.textContent).toContain("GitHub と一致");
    expect(header?.querySelector('summary[aria-label="その他の操作"]')).not.toBeNull();
    expect(
      [...(header?.querySelectorAll("button") ?? [])].some(
        (button) => button.textContent?.trim() === "保存",
      ),
    ).toBe(false);
    // The title span is hidden while an article is open, at every width
    // since ADR-100: the title heads the body instead.
    const titleSpan = [...(header?.querySelectorAll("span") ?? [])].find(
      (span) => span.textContent === "スマホの記事",
    );
    expect(titleSpan?.className).toContain("hidden");
    expect(titleSpan?.className).not.toContain("lg:block");
    // The preview toggle is icon-only on the phone, labelled for AT.
    const previewToggle = header?.querySelector<HTMLButtonElement>("button[aria-pressed]");
    expect(previewToggle?.getAttribute("aria-label")).toBe("プレビュー");
    // The icon now swaps between two mounted faces; the text label is the
    // span carrying the text.
    const previewLabel = [...(previewToggle?.querySelectorAll("span") ?? [])].find(
      (span) => span.textContent?.trim() === "プレビュー",
    );
    expect(previewLabel?.className).toContain("sr-only");

    // Settings and theme appear exactly once, inside the article-list drawer.
    expect(header?.querySelector('button[aria-label="設定"]')).toBeNull();
    const settingsButtons = [...host.querySelectorAll('button[aria-label="設定"]')];
    expect(settingsButtons).toHaveLength(1);
    expect(settingsButtons[0]?.closest("nav")).not.toBeNull();
    const themeButtons = [...host.querySelectorAll("button")].filter((button) =>
      button.getAttribute("aria-label")?.endsWith("モードにする"),
    );
    expect(themeButtons).toHaveLength(1);
    expect(themeButtons[0]?.closest("nav")).not.toBeNull();
  });
});

describe("phone Markdown toolbar", () => {
  it("scrolls in one row instead of wrapping, and labels every icon button", async () => {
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
    // ADR-090 Decision 5: hidden until the editing group holds focus.
    expect(toolbar?.classList.contains("hidden")).toBe(true);
    expect(toolbar?.className).toContain("group-focus-within/editing:flex");
    expect(toolbar?.className).toContain("lg:hidden");
    expect(toolbar?.className).toContain("overflow-x-auto");
    expect(toolbar?.className).toContain("flex-nowrap");
    expect(toolbar?.className).not.toContain("flex-wrap");
    expect(toolbar?.className).toContain(
      "[mask-image:linear-gradient(to_right,black_calc(100%_-_2rem),transparent)]",
    );

    const labels = Array.from(toolbar?.querySelectorAll("button") ?? []).map((button) => {
      expect(button.getAttribute("aria-label")).toBeTruthy();
      expect(button.getAttribute("title")).toBe(button.getAttribute("aria-label"));
      expect(button.className).toContain("shrink-0");
      expect(button.className).toContain("h-11");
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
    const { host, view, menuSlot } = await mountPublishedEditor("blog/mobile-ux-sheet.md");
    await openPhoneArticleInfo(menuSlot);

    const dialog = host.querySelector<HTMLDialogElement>('dialog[aria-label="記事情報"]');
    expect(dialog?.open).toBe(true);

    await clickButton(
      host.querySelector<HTMLButtonElement>('button[aria-label="記事情報を閉じる"]') ?? undefined,
    );

    expect(dialog?.open).toBe(false);
    expect(view.hasFocus).toBe(true);
  });

  it("does not focus the editor when the first width determination is narrow", async () => {
    localStorage.setItem("cms.pane.frontmatter", "open");
    const { view } = await mountPublishedEditor("blog/mobile-ux-initial-narrow.md");
    await act(async () => {
      await wait(50);
    });

    expect(view.hasFocus).toBe(false);
  });

  it("does not focus the editor when the window rotates from wide to narrow", async () => {
    screenWide = true;
    localStorage.setItem("cms.pane.frontmatter", "open");
    const { host, view } = await mountPublishedEditor("blog/mobile-ux-rotation.md");
    await act(async () => {
      await wait(30);
    });
    expect(view.hasFocus).toBe(false);

    await act(async () => {
      screenWide = false;
      fireMediaChange();
      await wait(50);
    });

    expect(view.hasFocus).toBe(false);
    expect(host.querySelector<HTMLDialogElement>('dialog[aria-label="記事情報"]')?.open).toBe(
      false,
    );
  });

  it("opens the history in the side pane and leaves the editor on screen (ADR-100)", async () => {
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

    const region = host.querySelector('[role="region"][aria-label="変更履歴"]');
    expect(region?.closest('aside[aria-label="記事情報"]')).not.toBeNull();
    expect(view.dom.closest("[hidden]")).toBeNull();

    await clickButton(buttonByText(host, "Frontmatter"));
    expect(host.querySelector('[role="region"][aria-label="変更履歴"]')).toBeNull();
  });

  it("jumps to a heading without focusing the editor on a coarse pointer", async () => {
    coarsePointer = true;
    const { host, view, menuSlot } = await mountPublishedEditor("blog/mobile-ux-outline-coarse.md");
    await openPhoneArticleInfo(menuSlot);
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
    const { host, view, menuSlot } = await mountPublishedEditor("blog/mobile-ux-outline-fine.md");
    await openPhoneArticleInfo(menuSlot);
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
  it("marks only the chosen tab with the primary band (ADR-089)", async () => {
    const { host } = await mountPublishedEditor("blog/mobile-ux-sidetab.md");

    expect(buttonByText(host, "Frontmatter")?.className).toContain("border-primary");
    expect(buttonByText(host, "アウトライン")?.className).not.toContain("border-primary");

    await clickButton(buttonByText(host, "アウトライン"));

    expect(buttonByText(host, "アウトライン")?.className).toContain("border-primary");
    expect(buttonByText(host, "Frontmatter")?.className).not.toContain("border-primary");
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

// #108: under the phone preview the editor subtree is display:none, but the
// header portals stay usable. Opening the 記事情報 sheet from there must
// return to the editor first, or the sheet's dialog opens invisibly and the
// whole page stays inert behind it.
describe("phone preview and the article-info sheet (#108)", () => {
  async function mountPhoneEditPage(
    id: string,
    patch: (body: Record<string, unknown>) => Promise<Response> | Response,
  ) {
    await clearUnsyncedChange(id).catch(() => {});
    const patchCalls: Array<Record<string, unknown>> = [];
    const doc = makeDoc({
      id,
      title: "スマホのプレビュー",
      slug: "preview-reveal",
      revision: "rev-1",
      frontmatterRaw: "title: スマホのプレビュー\nslug: preview-reveal\n",
    });
    const { body: _body, frontmatterRaw: _frontmatterRaw, ref: _ref, ...summary } = doc;
    const listOk = (data: unknown) =>
      new Response(JSON.stringify({ data, meta: { total: 1, nextCursor: null } }), {
        status: 200,
        headers: { "content-type": "application/json", "x-cms-api-version": CMS_API_VERSION },
      });
    const ok = (data: unknown) =>
      new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { "content-type": "application/json", "x-cms-api-version": CMS_API_VERSION },
      });
    const client = createCmsRpcClient("http://cms.local", {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        const method = init?.method ?? "GET";
        if (url.pathname === "/api/articles" && method === "GET") {
          return listOk([summary]);
        }
        if (url.pathname === "/api/articles/sync-state" && method === "GET") {
          return ok({ mainVersion: "main-v1", drafts: { [id]: doc.revision } });
        }
        if (url.pathname === "/api/articles/item" && method === "GET") {
          return ok(doc);
        }
        if (url.pathname === "/api/articles/item" && method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          patchCalls.push(body);
          return patch(body);
        }
        if (url.pathname === "/api/articles/backlinks" && method === "GET") {
          return ok([]);
        }
        if (url.pathname === "/api/settings" && method === "GET") {
          return ok({ revision: "settings-rev-1", settings: DEFAULT_CMS_SETTINGS });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      },
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(EditPage, {
          client,
          initialArticleId: id,
          pollIntervalMs: 60_000,
          syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 10_000 },
        }),
      );
    });
    cleanups.push(async () => {
      await act(async () => root.unmount());
      host.remove();
      await wait(20);
    });
    await waitFor(
      () =>
        host.querySelector("header summary") !== null && previewToggleOf(host)?.disabled === false,
      "phone header with an enabled preview toggle",
    );
    return { host, patchCalls };
  }

  function previewToggleOf(host: HTMLElement): HTMLButtonElement | undefined {
    return host.querySelector<HTMLButtonElement>("header button[aria-pressed]") ?? undefined;
  }

  async function openPreview(host: HTMLElement) {
    await clickButton(previewToggleOf(host));
    await waitFor(
      () => previewToggleOf(host)?.getAttribute("aria-pressed") === "true",
      "preview open",
    );
  }

  function sheetDialog(host: HTMLElement): HTMLDialogElement | undefined {
    return host.querySelector<HTMLDialogElement>('dialog[aria-label="記事情報"]') ?? undefined;
  }

  function expectSheetOpenVisibleAndPreviewClosed(host: HTMLElement) {
    const dialog = sheetDialog(host);
    expect(dialog?.open).toBe(true);
    // Not inside the display:none preview wrapper: no ancestor carries the
    // `hidden` class that edit.tsx puts on the editor under the preview.
    for (let node: HTMLElement | null = dialog ?? null; node; node = node.parentElement) {
      expect(node.classList.contains("hidden")).toBe(false);
    }
    expect(previewToggleOf(host)?.getAttribute("aria-pressed")).toBe("false");
    expect(host.querySelector('[aria-label="公開前プレビュー"]')).toBeNull();
  }

  it("choosing 記事情報 from the ⋯ menu under the preview closes the preview and shows the sheet", async () => {
    const { host } = await mountPhoneEditPage("blog/preview-reveal-info.md", async () =>
      jsonOk({}),
    );
    await openPreview(host);

    await openPhoneArticleInfo(host.querySelector<HTMLElement>("header") as HTMLElement);
    await waitFor(() => sheetDialog(host)?.open === true, "article-info sheet to open");

    expectSheetOpenVisibleAndPreviewClosed(host);
  });

  it("a manual save answered with a frontmatter problem under the preview closes the preview and shows the sheet", async () => {
    const id = "blog/preview-reveal-save.md";
    let releasePatch: (response: Response) => void = () => {};
    const patchGate = new Promise<Response>((resolve) => {
      releasePatch = resolve;
    });
    const { host, patchCalls } = await mountPhoneEditPage(id, () => patchGate);

    // An unsynced edit turns the header status into the manual-save button.
    const contentDom = host.querySelector<HTMLElement>(".cm-content");
    const view = contentDom ? EditorView.findFromDOM(contentDom) : null;
    expect(view).not.toBeNull();
    await typeAtEnd(view as EditorView, "追記");
    const header = host.querySelector<HTMLElement>("header") as HTMLElement;
    await waitFor(() => statusSaveButton(header) !== undefined, "status save button");

    // Start the save, open the preview while it is in flight, then let the
    // server answer with a frontmatter refusal (#108): the panel must come
    // back to the editor instead of opening invisibly underneath it.
    await clickButton(statusSaveButton(header));
    await waitFor(() => patchCalls.length === 1, "manual save to reach the server");
    await openPreview(host);

    await act(async () => {
      releasePatch(jsonErr(422, "INVALID_FRONTMATTER", "Frontmatter cannot be saved."));
      await wait(30);
    });
    await waitFor(() => sheetDialog(host)?.open === true, "frontmatter sheet to open");

    expect(patchCalls).toHaveLength(1);
    expectSheetOpenVisibleAndPreviewClosed(host);
  });
});
