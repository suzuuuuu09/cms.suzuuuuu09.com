import type { renderPreviewHtml as portfolioRenderPreviewHtml } from "@suzuuuuu09/portfolio-core/browser";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { describeThrownError } from "@/lib/api-error-display";
import { PUBLIC_ASSET_BASE_URL } from "@/lib/editor-image-blocks";

export type PreviewHtmlRenderer = typeof portfolioRenderPreviewHtml;

/**
 * Authenticated draft-asset URL for one preview asset key (ADR-074).
 * `assetKey` is `assets/<file name>` as produced by the preview renderer.
 */
function resolvePreviewAssetUrl(assetKey: string): string {
  return `/api/assets?key=${encodeURIComponent(assetKey)}`;
}

/**
 * The one-time public fallback for a preview media source (ADR-071's rule):
 * only sources that came from the authenticated `/api/assets` resolver map
 * back to their public file name; anything else has no fallback.
 */
function previewPublicFallbackUrl(src: string | null): string | null {
  if (!src) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(src, "https://cms.invalid/");
  } catch {
    return null;
  }
  if (url.pathname !== "/api/assets") {
    return null;
  }
  const key = url.searchParams.get("key");
  if (!key) {
    return null;
  }
  const fileName = key.slice(key.lastIndexOf("/") + 1);
  if (!fileName || fileName.includes("..")) {
    return null;
  }
  return `${PUBLIC_ASSET_BASE_URL}${encodeURIComponent(fileName)}`;
}

// Loaded on the first preview open only (ADR-074): the shared renderer and
// its styles stay out of the editor's initial bundle until they are needed.
let browserModulePromise: Promise<typeof import("@suzuuuuu09/portfolio-core/browser")> | null =
  null;
let stylesPromise: Promise<unknown> | null = null;
let katexStylesPromise: Promise<unknown> | null = null;

function loadBrowserModule(): Promise<typeof import("@suzuuuuu09/portfolio-core/browser")> {
  browserModulePromise ??= import("@suzuuuuu09/portfolio-core/browser").catch((error: unknown) => {
    // A failed load must not wedge later opens on the same rejection.
    browserModulePromise = null;
    throw error;
  });
  return browserModulePromise;
}

function loadPreviewStyles(): Promise<unknown> {
  stylesPromise ??= import("@suzuuuuu09/portfolio-core/styles").catch((error: unknown) => {
    stylesPromise = null;
    throw error;
  });
  return stylesPromise;
}

function loadKatexStyles(): Promise<unknown> {
  katexStylesPromise ??= import("katex/dist/katex.min.css").catch((error: unknown) => {
    katexStylesPromise = null;
    throw error;
  });
  return katexStylesPromise;
}

interface ArticlePreviewProps {
  /** Editor body only — Frontmatter is kept apart by the editor (ADR-053). */
  markdown: string;
  /** Test seam (like EditPage's client): defaults to the shared renderer. */
  renderPreviewHtml?: PreviewHtmlRenderer;
}

/**
 * One-shot pre-publication preview (ADR-074). Mounted fresh on every open,
 * so the markdown captured at toggle time is rendered exactly once; typing
 * in the hidden editor meanwhile does not re-render it.
 */
export function ArticlePreview({ markdown, renderPreviewHtml }: ArticlePreviewProps) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const render = renderPreviewHtml ?? (await loadBrowserModule()).renderPreviewHtml;
        const styles = loadPreviewStyles();
        const result = await render(markdown, { resolveAssetUrl: resolvePreviewAssetUrl });
        await styles;
        // KaTeX's stylesheet is only worth its bytes when the text has math.
        if (result.hasMath) {
          await loadKatexStyles();
        }
        if (!cancelled) {
          setHtml(result.html);
        }
      } catch (caught) {
        if (!cancelled) {
          setError(describeThrownError(caught));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [markdown, renderPreviewHtml]);

  // Links must never navigate the editor page away (ADR-074), and media must
  // not leak the CMS page as referrer when it falls back to the public copy.
  // A layout effect, not a passive one: a fast 404 could otherwise fire its
  // `error` before the listener exists and skip the public fallback.
  useLayoutEffect(() => {
    if (html === null) {
      return;
    }
    const root = contentRef.current;
    if (!root) {
      return;
    }
    for (const anchor of root.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
    }
    for (const media of root.querySelectorAll("img, video")) {
      // The attribute, not the property: HTMLVideoElement has no typed
      // `referrerPolicy`, and the content attribute drives the load either way.
      media.setAttribute("referrerpolicy", "no-referrer");
    }

    // `error` does not bubble (and fires on <source>, not its <video>), so
    // it is caught in the capture phase and the fallback happens once.
    const handleMediaError = (event: Event) => {
      const target = event.target;
      if (
        !(target instanceof HTMLImageElement) &&
        !(target instanceof HTMLVideoElement) &&
        !(target instanceof HTMLSourceElement)
      ) {
        return;
      }
      const owner =
        target instanceof HTMLSourceElement
          ? (target.parentElement?.closest("video") ?? target)
          : target;
      if (owner.dataset.previewFallback !== undefined) {
        return;
      }
      const fallbackUrl = previewPublicFallbackUrl(target.getAttribute("src"));
      if (!fallbackUrl) {
        return;
      }
      owner.dataset.previewFallback = "1";
      // Set the policy before assigning `src`, so the load itself carries it.
      owner.setAttribute("referrerpolicy", "no-referrer");
      if (target instanceof HTMLSourceElement) {
        target.src = fallbackUrl;
        const video = target.parentElement?.closest("video");
        if (video instanceof HTMLVideoElement) {
          video.load();
        }
      } else {
        target.src = fallbackUrl;
      }
    };
    root.addEventListener("error", handleMediaError, true);
    return () => root.removeEventListener("error", handleMediaError, true);
  }, [html]);

  if (error !== null) {
    return (
      <div className="h-full overflow-y-auto" aria-label="公開前プレビュー">
        <p role="alert" className="p-4 text-sm text-destructive">
          プレビューの描画に失敗しました。{error}「編集」に戻って編集を続けてください。
        </p>
      </div>
    );
  }

  return (
    // `relative` contains the sr-only footnote heading, which would otherwise extend the document.
    <div
      data-pane-flip-body
      className="relative h-full overflow-y-auto"
      aria-label="公開前プレビュー"
    >
      {html === null ? (
        <p role="status" className="p-4 text-sm text-muted-foreground">
          プレビューを描画中…
        </p>
      ) : (
        <div className="motion-view-enter mx-auto w-full max-w-3xl px-4 py-6">
          <div
            ref={contentRef}
            className="markdown-content"
            // The shared renderer returns sanitized HTML (ADR-049).
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </div>
      )}
    </div>
  );
}
