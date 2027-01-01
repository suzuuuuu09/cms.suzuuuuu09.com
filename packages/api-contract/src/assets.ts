import { readFrontmatter } from "./frontmatter";
import { DEFAULT_CMS_SETTINGS } from "./settings";

export const MAX_ASSET_UPLOAD_BYTES = 10_000_000;

// 95 MB stays under the Cloudflare Free plan's 100 MB request limit (ADR-080).
export const MAX_VIDEO_UPLOAD_BYTES = 95_000_000;

export function scaledSize(
  width: number,
  height: number,
  maxLongEdgePx = DEFAULT_CMS_SETTINGS.image.maxLongEdgePx,
): { width: number; height: number } {
  const longEdge = Math.max(width, height);
  if (longEdge <= maxLongEdgePx || longEdge <= 0) {
    return { width, height };
  }
  const scale = maxLongEdgePx / longEdge;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export type UploadSourceDecision = "original" | "convert";

export function decideUploadSource(input: {
  type: string;
  width: number;
  height: number;
  maxLongEdgePx?: number;
}): UploadSourceDecision {
  const maxLongEdgePx = input.maxLongEdgePx ?? DEFAULT_CMS_SETTINGS.image.maxLongEdgePx;
  if (input.type === "image/webp" && Math.max(input.width, input.height) <= maxLongEdgePx) {
    return "original";
  }
  return "convert";
}

/** `![[file.webp]]`: the reference existing Obsidian-style articles use. */
export function imageReferenceForKey(key: string): string {
  const basename = key.slice(key.lastIndexOf("/") + 1);
  return `![[${basename}]]`;
}

export const ASSET_KEY_RE =
  /^assets\/[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]+(?:-[0-9a-f]{8})?\.(?:webp|mp4)$/;

export interface ReferencingArticle {
  id: string;
  body: string;
  frontmatterRaw: string;
}

const WIKI_EMBED_RE = /!\[\[([^[\]\r\n]+)\]\]/g;
const ASSETS_REFERENCE_RE = /assets\/([A-Za-z0-9][A-Za-z0-9._-]*)/g;

function addReference(references: Map<string, string[]>, key: string, articleId: string): void {
  const existing = references.get(key);
  if (existing) {
    if (!existing.includes(articleId)) {
      existing.push(articleId);
    }
  } else {
    references.set(key, [articleId]);
  }
}

function withoutTrailingDots(fileName: string): string {
  return fileName.replace(/\.+$/, "");
}

function referencesInText(
  text: string,
  articleId: string,
  references: Map<string, string[]>,
  includeWikiEmbeds: boolean,
): void {
  if (includeWikiEmbeds) {
    for (const match of text.matchAll(WIKI_EMBED_RE)) {
      const inner = match[1] ?? "";
      const target = (inner.split("|", 1)[0] ?? "").trim();
      // `![[assets/foo.webp]]` and `![[foo.webp]]` both name the draft key `assets/foo.webp`.
      const basename = withoutTrailingDots(target.slice(target.lastIndexOf("/") + 1).trim());
      if (basename) {
        addReference(references, `assets/${basename}`, articleId);
      }
    }
  }
  for (const match of text.matchAll(ASSETS_REFERENCE_RE)) {
    const filename = withoutTrailingDots(match[1] ?? "");
    if (filename) {
      addReference(references, `assets/${filename}`, articleId);
    }
  }
}

const WIKI_EMBED_WRAPPER_RE = /^!\[\[([^\]]*)\]\]$/;
// The image-extension gate portfolio-core applies to bare thumbnail names
// (`buildThumbnailUrl` -> `resolveAssetKey`); its `assets/` branch has no extension check.
const IMAGE_EXTENSION_RE = /\.(?:jpe?g|png|gif|webp|avif|svg)$/i;

/**
 * The site strips only `![[`/`]]` from these values (`cleanAssetPath`, no
 * trimming in `resolveAssetKey` itself) and uses values starting with `assets/`
 * verbatim as the R2 key. A bare name is placed under `assets/` only with an
 * image extension and no path. Plain `[[...]]` links and `|alias` suffixes are
 * not resolved by that path.
 */
function mediaFieldKey(value: string): string | null {
  let target = value.trim();
  const embed = WIKI_EMBED_WRAPPER_RE.exec(target);
  if (embed) {
    target = (embed[1] ?? "").trim();
  } else if (target.startsWith("![[") || target.startsWith("[[")) {
    return null;
  }
  if (target.startsWith("assets/")) {
    const key = withoutTrailingDots(target);
    const remainder = key.slice("assets/".length);
    if (!remainder || key.includes("..") || key.includes("\\") || !IMAGE_EXTENSION_RE.test(key)) {
      return null;
    }
    return key;
  }
  const filename = withoutTrailingDots(target);
  if (
    !filename ||
    filename.startsWith(".") ||
    filename.includes("/") ||
    filename.includes("..") ||
    filename.includes("\\") ||
    !IMAGE_EXTENSION_RE.test(filename)
  ) {
    return null;
  }
  return `assets/${filename}`;
}

function stringsOf(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string");
  }
  return [];
}

function referencesInMediaFields(
  frontmatterRaw: string,
  articleId: string,
  references: Map<string, string[]>,
): void {
  let fields: ReturnType<typeof readFrontmatter>;
  try {
    fields = readFrontmatter(frontmatterRaw);
  } catch {
    referencesInText(frontmatterRaw, articleId, references, true);
    return;
  }
  if (!fields.ok) {
    referencesInText(frontmatterRaw, articleId, references, true);
    return;
  }
  const values = [
    ...(typeof fields.fields.thumbnail === "string" ? [fields.fields.thumbnail] : []),
    ...stringsOf(fields.fields.carousel),
  ];
  for (const value of values) {
    const key = mediaFieldKey(value);
    if (key) {
      addReference(references, key, articleId);
    }
  }
}

/**
 * Every `assets/<basename>` key referenced by the given articles, mapped to
 * the IDs of the articles referencing it. Code blocks are not excluded,
 * because missing a reference could delete an image in use.
 */
export function extractReferencedAssetKeys(articles: ReferencingArticle[]): Map<string, string[]> {
  const references = new Map<string, string[]>();
  for (const article of articles) {
    referencesInText(article.body, article.id, references, true);
    referencesInText(article.frontmatterRaw, article.id, references, false);
    referencesInMediaFields(article.frontmatterRaw, article.id, references);
  }
  return references;
}
