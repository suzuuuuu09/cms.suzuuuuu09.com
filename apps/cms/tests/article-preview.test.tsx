// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { createCmsRpcClient, type CmsRpcClient } from "@cms/api-contract/client";
import { DEFAULT_CMS_SETTINGS } from "@cms/api-contract/schemas";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { PreviewHtmlRenderer } from "@/components/article-preview";
import { PUBLIC_ASSET_BASE_URL } from "@/lib/editor-image-blocks";
import { clearUnsyncedChange, recordEdit } from "@/lib/unsynced-changes";
import EditPage from "@/pages/edit";
import { cleanups, jsonOk, makeDoc, typeAtEnd } from "./editor-harness";
import { wait, waitFor as sharedWaitFor } from "./test-utils";

const ARTICLE_ID = "blog/article-preview.md";
const SECOND_ARTICLE_ID = "blog/article-preview-second.md";

// Holds the editor's IndexedDB resume lookup until the test releases it, so
// the loading window (toggle disabled, no editor handle) is deterministic.
const resumeGate = vi.hoisted(() => {
  let held: Promise<void> | null = null;
  let releaseHeld: (() => void) | null = null;
  return {
    hold() {
      held = new Promise<void>((resolve) => {
        releaseHeld = resolve;
      });
    },
    release() {
      releaseHeld?.();
      releaseHeld = null;
      held = null;
    },
    get promise() {
      return held ?? Promise.resolve();
    },
  };
});

vi.mock("@/lib/unsynced-changes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/unsynced-changes")>();
  return {
    ...actual,
    loadUnsyncedChange: async (...args: Parameters<typeof actual.loadUnsyncedChange>) => {
      await resumeGate.promise;
      return actual.loadUnsyncedChange(...args);
    },
  };
});
const FRONTMATTER =
  "title: フロントマターのタイトル\nslug: preview-frontmatter-slug\ndescription: フロントマターだけの文字列\n";

function jsonOkWithMeta<T>(data: T) {
  return new Response(JSON.stringify({ data, meta: { total: 1, nextCursor: null } }), {
    status: 200,
    headers: { "content-type": "application/json", "x-cms-api-version": "1" },
  });
}

/** An EditPage client serving one article with the given body. */
function createPreviewClient(body: string, articleId: string = ARTICLE_ID): CmsRpcClient {
  const doc = makeDoc({
    id: articleId,
    title: "フロントマターのタイトル",
    body,
    frontmatterRaw: FRONTMATTER,
  });
  const { body: _body, frontmatterRaw: _frontmatterRaw, ref: _ref, ...summary } = doc;
  return createCmsRpcClient("http://cms.local", {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/articles" && method === "GET") {
        return jsonOkWithMeta([summary]);
      }
      if (url.pathname === "/api/articles/sync-state" && method === "GET") {
        return jsonOk({ mainVersion: "main-v1", drafts: { [articleId]: doc.revision } });
      }
      if (url.pathname === "/api/articles/item" && method === "GET") {
        return jsonOk(doc);
      }
      if (url.pathname === "/api/articles/backlinks" && method === "GET") {
        return jsonOk([]);
      }
      if (url.pathname === "/api/settings" && method === "GET") {
        return jsonOk({ revision: "rev-1", settings: DEFAULT_CMS_SETTINGS });
      }
      if (url.pathname === "/api/articles/item" && method === "PATCH") {
        const patchBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonOk({
          ...doc,
          body: String(patchBody.body ?? doc.body),
          frontmatterRaw: String(patchBody.frontmatterRaw ?? doc.frontmatterRaw),
          revision: "rev-2",
        });
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}`);
    },
  });
}

async function mountEditPage(
  body: string,
  renderPreviewHtml?: PreviewHtmlRenderer,
  articleId: string = ARTICLE_ID,
  waitForEditor = true,
) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const renderPage = async (nextBody: string, nextArticleId: string) => {
    await act(async () => {
      root.render(
        createElement(EditPage, {
          client: createPreviewClient(nextBody, nextArticleId),
          initialArticleId: nextArticleId,
          pollIntervalMs: 60_000,
          syncTimings: {
            localSaveDelayMs: 20,
            localSaveMaxWaitMs: 60,
            remoteSaveDelayMs: 5_000,
            remoteSaveMaxWaitMs: 5_000,
            backoffInitialMs: 40,
            backoffMaxMs: 160,
          },
          ...(renderPreviewHtml ? { renderPreviewHtml } : {}),
        }),
      );
    });
  };
  await renderPage(body, articleId);
  if (waitForEditor) {
    for (let attempt = 0; attempt < 100 && !host.querySelector(".cm-content"); attempt += 1) {
      await act(() => wait(10));
    }
    if (!host.querySelector(".cm-content")) {
      throw new Error("editor did not mount");
    }
  }
  cleanups.push(async () => {
    await act(async () => root.unmount());
    host.remove();
    await wait(20);
  });
  return { host, rerender: renderPage };
}

// The first preview open dynamically imports the shared renderer, which is
// slower than the editor's own mount, so it gets more attempts than the
// shared default.
async function waitFor(check: () => boolean, description: string): Promise<void> {
  return sharedWaitFor(check, description, { attempts: 1_000 });
}

function previewToggle(host: HTMLElement): HTMLButtonElement {
  const header = host.querySelector("header");
  const toggle = header?.querySelector<HTMLButtonElement>("button[aria-pressed]");
  if (!toggle) {
    throw new Error("preview toggle not found");
  }
  return toggle;
}

function previewRegion(host: HTMLElement): HTMLElement {
  const region = host.querySelector<HTMLElement>('[aria-label="公開前プレビュー"]');
  if (!region) {
    throw new Error("preview region not found");
  }
  return region;
}

function previewContent(host: HTMLElement): HTMLElement {
  const content = previewRegion(host).querySelector<HTMLElement>(".markdown-content");
  if (!content) {
    throw new Error("preview content not found");
  }
  return content;
}

async function openPreview(host: HTMLElement): Promise<HTMLElement> {
  await act(async () => {
    previewToggle(host).click();
  });
  // An image-only body renders no text, so existence of the rendered
  // container — not its text — is the settled signal.
  await waitFor(
    () => previewRegion(host).querySelector(".markdown-content") !== null,
    "preview to render",
  );
  return previewContent(host);
}

async function closePreview(host: HTMLElement): Promise<void> {
  await act(async () => {
    previewToggle(host).click();
  });
  await act(() => wait(30));
}

function editorView(host: HTMLElement): EditorView {
  const contentDom = host.querySelector<HTMLElement>(".cm-content");
  const view = contentDom ? EditorView.findFromDOM(contentDom) : null;
  if (!view) {
    throw new Error("editor view not found");
  }
  return view;
}

beforeEach(async () => {
  resumeGate.release();
  await clearUnsyncedChange(ARTICLE_ID);
  await clearUnsyncedChange(SECOND_ARTICLE_ID);
});

describe("pre-publication preview in the editor (ADR-074)", () => {
  it(
    "renders the editor body in .markdown-content when toggled on",
    { timeout: 30_000 },
    async () => {
      const { host } = await mountEditPage("# 見出し\n\n本文の段落です。\n");

      const content = await openPreview(host);

      expect(previewToggle(host).getAttribute("aria-pressed")).toBe("true");
      expect(content.querySelector("h1")?.textContent).toContain("見出し");
      expect(content.textContent).toContain("本文の段落です。");
    },
  );

  it("does not render Frontmatter", { timeout: 30_000 }, async () => {
    const { host } = await mountEditPage("# 本文の見出し\n\n本文です。\n");

    const text = (await openPreview(host)).textContent ?? "";

    expect(text).toContain("本文の見出し");
    expect(text).not.toContain("フロントマターのタイトル");
    expect(text).not.toContain("フロントマターだけの文字列");
    expect(text).not.toContain("preview-frontmatter-slug");
  });

  it(
    "resolves a wiki image embed through the authenticated asset API",
    { timeout: 30_000 },
    async () => {
      const { host } = await mountEditPage("![[a.webp]]\n");

      const content = await openPreview(host);
      const img = content.querySelector("img");

      expect(img?.getAttribute("src")).toBe("/api/assets?key=assets%2Fa.webp");
    },
  );

  it(
    "falls back exactly once to the public URL when the preview image fails to load",
    { timeout: 30_000 },
    async () => {
      const { host } = await mountEditPage("![[a.webp]]\n");
      const content = await openPreview(host);
      const img = content.querySelector<HTMLImageElement>("img");
      if (!img) {
        throw new Error("preview image not found");
      }

      await act(async () => {
        img.dispatchEvent(new Event("error"));
      });
      expect(img.getAttribute("src")).toBe(`${PUBLIC_ASSET_BASE_URL}a.webp`);
      expect(img.referrerPolicy).toBe("no-referrer");

      // The public copy failing too must not trigger another replacement.
      await act(async () => {
        img.dispatchEvent(new Event("error"));
      });
      expect(img.getAttribute("src")).toBe(`${PUBLIC_ASSET_BASE_URL}a.webp`);
    },
  );

  it(
    "falls back exactly once to the public URL when the preview video fails to load",
    { timeout: 30_000 },
    async () => {
      const { host } = await mountEditPage("![[v.mp4]]\n");
      const content = await openPreview(host);
      const video = content.querySelector<HTMLVideoElement>("video");
      if (!video) {
        throw new Error("preview video not found");
      }
      expect(video.getAttribute("src")).toBe("/api/assets?key=assets%2Fv.mp4");

      await act(async () => {
        video.dispatchEvent(new Event("error"));
      });
      expect(video.getAttribute("src")).toBe(`${PUBLIC_ASSET_BASE_URL}v.mp4`);
      expect(video.getAttribute("referrerpolicy")).toBe("no-referrer");

      // The public copy failing too must not trigger another replacement.
      await act(async () => {
        video.dispatchEvent(new Event("error"));
      });
      expect(video.getAttribute("src")).toBe(`${PUBLIC_ASSET_BASE_URL}v.mp4`);
    },
  );

  it(
    "falls back a video <source> to the public URL once and reloads the video",
    { timeout: 30_000 },
    async () => {
      // The shared renderer emits the video's `src` itself and strips raw
      // `<source src>` media, so this shape is fed through the injected
      // renderer to pin the preview's source-element handling.
      let loadCalls = 0;
      const originalLoad = HTMLVideoElement.prototype.load;
      HTMLVideoElement.prototype.load = function () {
        loadCalls += 1;
      };
      try {
        const renderer: PreviewHtmlRenderer = async () => ({
          html: '<p><video controls><source src="/api/assets?key=assets%2Fv.mp4" type="video/mp4"></video></p>',
          hasMath: false,
        });
        const { host } = await mountEditPage("動画\n", renderer);
        const content = await openPreview(host);
        const source = content.querySelector<HTMLSourceElement>("source");
        const video = content.querySelector<HTMLVideoElement>("video");
        if (!source || !video) {
          throw new Error("preview video/source not found");
        }
        expect(source.getAttribute("src")).toBe("/api/assets?key=assets%2Fv.mp4");

        await act(async () => {
          source.dispatchEvent(new Event("error"));
        });
        expect(source.getAttribute("src")).toBe(`${PUBLIC_ASSET_BASE_URL}v.mp4`);
        expect(video.getAttribute("referrerpolicy")).toBe("no-referrer");
        expect(loadCalls).toBe(1);

        // A second failure from the public copy changes nothing further.
        await act(async () => {
          source.dispatchEvent(new Event("error"));
        });
        expect(source.getAttribute("src")).toBe(`${PUBLIC_ASSET_BASE_URL}v.mp4`);
        expect(loadCalls).toBe(1);
      } finally {
        HTMLVideoElement.prototype.load = originalLoad;
      }
    },
  );

  it("does not output a script element from the body", { timeout: 30_000 }, async () => {
    const { host } = await mountEditPage(
      '通常の本文\n\n<script>window.__previewScript = "実行されてはいけない"</script>\n',
    );

    const content = await openPreview(host);

    expect(content.querySelector("script")).toBeNull();
    expect(content.textContent).not.toContain("実行されてはいけない");
    expect(content.textContent).toContain("通常の本文");
  });

  it("opens preview links in a new tab and renders math", { timeout: 30_000 }, async () => {
    const { host } = await mountEditPage(
      "本文と [リンク](https://example.com) です。\n\n$x + 1$\n",
    );

    const content = await openPreview(host);
    const link = [...content.querySelectorAll<HTMLAnchorElement>("a[href]")].find((anchor) =>
      anchor.getAttribute("href")?.startsWith("https://example.com"),
    );

    expect(link?.target).toBe("_blank");
    expect(link?.rel).toBe("noopener noreferrer");
    expect(content.querySelector(".katex")).not.toBeNull();
  });

  it(
    "keeps the editor text and undo history when returning from the preview",
    { timeout: 30_000 },
    async () => {
      const { host } = await mountEditPage("# 見出し\n\n本文\n");
      const view = editorView(host);
      await typeAtEnd(view, "追記テキスト");

      // The preview captures the body as it stands at toggle time, unsynced
      // typing included.
      const content = await openPreview(host);
      expect(content.textContent).toContain("追記テキスト");

      await closePreview(host);
      expect(host.querySelector('[aria-label="公開前プレビュー"]')).toBeNull();
      expect(previewToggle(host).getAttribute("aria-pressed")).toBe("false");
      // The editor was hidden, not remounted: the typed text is still there…
      expect(editorView(host).state.doc.toString()).toContain("追記テキスト");

      // …and so is its undo history.
      await act(async () => {
        undo(editorView(host));
      });
      expect(editorView(host).state.doc.toString()).not.toContain("追記テキスト");
    },
  );

  it(
    "moves focus into the preview on open and back to its toggle on close",
    { timeout: 30_000 },
    async () => {
      const { host } = await mountEditPage("# 見出し\n\n本文\n");

      await openPreview(host);

      const focusedInPreview = document.activeElement as HTMLElement | null;
      expect(focusedInPreview?.tabIndex).toBe(-1);
      expect(host.contains(focusedInPreview)).toBe(true);
      expect(focusedInPreview?.textContent).toContain("本文");

      await closePreview(host);

      expect(document.activeElement).toBe(previewToggle(host));
    },
  );

  it(
    "shows an alert and lets the user return to editing when rendering fails",
    { timeout: 30_000 },
    async () => {
      const failing: PreviewHtmlRenderer = async () => {
        throw new Error("描画に失敗させた");
      };
      const { host } = await mountEditPage("本文\n", failing);

      await act(async () => {
        previewToggle(host).click();
      });
      await waitFor(
        () => previewRegion(host).querySelector('[role="alert"]') !== null,
        "render error alert",
      );

      const alert = previewRegion(host).querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("プレビューの描画に失敗しました");
      expect(alert?.textContent).toContain("描画に失敗させた");

      await closePreview(host);
      expect(host.querySelector('[aria-label="公開前プレビュー"]')).toBeNull();
      expect(editorView(host).state.doc.toString()).toContain("本文");
    },
  );

  it(
    "keeps the toggle disabled until the resumed body is editable, then previews it",
    { timeout: 30_000 },
    async () => {
      const remoteBody = "# 見出し\n\nリモート本文\n";
      const resumedBody = `${remoteBody}未同期の再開本文\n`;
      const remoteDoc = makeDoc({
        id: ARTICLE_ID,
        body: remoteBody,
        frontmatterRaw: FRONTMATTER,
        revision: "rev-1",
      });
      await recordEdit(
        ARTICLE_ID,
        { body: resumedBody, frontmatterRaw: FRONTMATTER },
        remoteDoc,
        "rev-1",
      );

      // While the resumed body is still loading there is no editor handle,
      // so the toggle must stay disabled instead of previewing remote text.
      resumeGate.hold();
      const { host, rerender } = await mountEditPage(remoteBody, undefined, ARTICLE_ID, false);
      await waitFor(() => {
        const toggle = host.querySelector<HTMLButtonElement>("header button[aria-pressed]");
        return toggle !== null && toggle.disabled;
      }, "toggle disabled while the editor loads");
      expect(host.querySelector(".cm-content")).toBeNull();

      resumeGate.release();
      await waitFor(
        () => host.querySelector(".cm-content") !== null && !previewToggle(host).disabled,
        "editor to become ready",
      );
      const content = await openPreview(host);
      expect(content.textContent).toContain("未同期の再開本文");
      expect(content.textContent).toContain("リモート本文");
      await closePreview(host);

      // Switching articles disables the toggle again until that editor's
      // resumed body is on screen, then re-enables it.
      resumeGate.hold();
      await rerender("# 2記事目\n\n2記事目の本文\n", SECOND_ARTICLE_ID);
      await waitFor(() => {
        const toggle = host.querySelector<HTMLButtonElement>("header button[aria-pressed]");
        return toggle !== null && toggle.disabled && host.querySelector(".cm-content") === null;
      }, "toggle disabled after switching articles");

      resumeGate.release();
      await waitFor(
        () => host.querySelector(".cm-content") !== null && !previewToggle(host).disabled,
        "second editor to become ready",
      );
      const secondContent = await openPreview(host);
      expect(secondContent.textContent).toContain("2記事目の本文");
    },
  );
});
