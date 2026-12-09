// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { createCmsRpcClient, type CmsRpcClient } from "@cms/api-contract/client";
import { DEFAULT_CMS_SETTINGS } from "@cms/api-contract/schemas";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import type { PreviewHtmlRenderer } from "@/components/article-preview";
import { PUBLIC_ASSET_BASE_URL } from "@/lib/editor-image-blocks";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import EditPage from "@/pages/edit";
import { cleanups, jsonOk, makeDoc, typeAtEnd, wait } from "./editor-harness";

const ARTICLE_ID = "blog/article-preview.md";
const FRONTMATTER =
  "title: フロントマターのタイトル\nslug: preview-frontmatter-slug\ndescription: フロントマターだけの文字列\n";

function jsonOkWithMeta<T>(data: T) {
  return new Response(JSON.stringify({ data, meta: { total: 1, nextCursor: null } }), {
    status: 200,
    headers: { "content-type": "application/json", "x-cms-api-version": "1" },
  });
}

/** An EditPage client serving one article with the given body. */
function createPreviewClient(body: string): CmsRpcClient {
  const doc = makeDoc({
    id: ARTICLE_ID,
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
        return jsonOk({ mainVersion: "main-v1", drafts: { [ARTICLE_ID]: doc.revision } });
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

async function mountEditPage(body: string, renderPreviewHtml?: PreviewHtmlRenderer) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(EditPage, {
        client: createPreviewClient(body),
        initialArticleId: ARTICLE_ID,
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
  for (let attempt = 0; attempt < 100 && !host.querySelector(".cm-content"); attempt += 1) {
    await act(() => wait(10));
  }
  if (!host.querySelector(".cm-content")) {
    throw new Error("editor did not mount");
  }
  cleanups.push(async () => {
    await act(async () => root.unmount());
    host.remove();
    await wait(20);
  });
  return { host };
}

async function waitFor(check: () => boolean, description: string): Promise<void> {
  // The first preview open dynamically imports the shared renderer, which is
  // slower than the editor's own mount.
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (check()) {
      return;
    }
    await act(() => wait(10));
  }
  throw new Error(`${description} never happened`);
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
  await clearUnsyncedChange(ARTICLE_ID);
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
});
