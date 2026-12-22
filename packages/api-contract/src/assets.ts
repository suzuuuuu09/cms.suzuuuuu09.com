// Pure upload-size decisions shared by the Web editor and the CLI
// (ADR-047, ADR-068, ADR-070, ADR-077). Kept free of browser and Bun APIs
// so both sides apply exactly the same rules.
import { readFrontmatter } from "./frontmatter";
import { DEFAULT_CMS_SETTINGS } from "./settings";

export { stripWebpMetadata } from "./webp";

// Matches the server-side limit in ADR-068.
export const MAX_ASSET_UPLOAD_BYTES = 10_000_000;

// The video limit (ADR-080): 95 MB stays under the Workers Free 100 MB
// request limit while the body is streamed to R2 without buffering.
export const MAX_VIDEO_UPLOAD_BYTES = 95_000_000;

/** The target size: shrink a long edge over the limit, never enlarge. */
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

/**
 * ADR-070: an original WebP that needs no shrink goes up without re-encoding
 * (less its metadata, `stripWebpMetadata`); every other image is converted, even when the result would be larger than the
 * original (the server accepts nothing but WebP). `allowLargerOutput` is
 * applied by the caller once the converted size is known (ADR-073).
 */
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

/**
 * The only key shapes an upload creates, and so the only ones a download may
 * serve (ADR-068, ADR-069; `.mp4` added by ADR-080). New uploads append an
 * 8-hex random suffix after the millisecond timestamp (ADR-094); keys minted
 * before that keep working, so the suffix stays optional here.
 */
export const ASSET_KEY_RE =
  /^assets\/[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]+(?:-[0-9a-f]{8})?\.(?:webp|mp4)$/;

export interface ReferencingArticle {
  id: string;
  body: string;
  frontmatterRaw: string;
}

// Excluding `[` from the embed name cannot miss a deletable key: only keys
// matching ASSET_KEY_RE above are ever deleted, and those filenames contain
// no `[`. It also stops a nested embed such as `![[メモ ![[foo-...webp]]`
// from being swallowed as one name, so the inner `![[` is read instead.
const WIKI_EMBED_RE = /!\[\[([^[\]\r\n]+)\]\]/g;
// Any `assets/<filename>` mention counts as a reference. This is deliberately
// greedy about where it matches (prose, links, public URLs, code blocks) so a
// deletion never proceeds on a reference the extractor happened to skip.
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

// A sentence-final period is punctuation, not part of the filename.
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
      // Normalize to the flat basename: `![[assets/foo.webp]]` and
      // `![[foo.webp]]` both name the draft key `assets/foo.webp`, and a
      // vault path still names its basename (conservative for deletion).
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
// (`buildThumbnailUrl` -> `resolveAssetKey`): only these extensions are
// placed under `assets/` by the site. The site's own `assets/` branch has
// no extension check; it is kept here as a guard so a media value naming a
// non-image cannot invent a key that blocks publishing.
const IMAGE_EXTENSION_RE = /\.(?:jpe?g|png|gif|webp|avif|svg)$/i;

/**
 * The asset key one `thumbnail`/`carousel` value resolves to on the site,
 * or `null` when this pass must not count it.
 *
 * The site strips only `![[`/`]]` from these values (`cleanAssetPath`, no
 * trimming in `resolveAssetKey` itself; the value-level trim here is the
 * frontmatter pass's own) and uses values starting with `assets/`
 * verbatim as the R2 key — nested segments and spaces included — so those
 * are registered exactly as written, subject only to the guards below.
 * A bare name is placed under `assets/` only with an image extension and
 * no path. Plain `[[...]]` links and `|alias` suffixes are not resolved
 * by that path, so they fail here instead of inventing a key.
 */
function mediaFieldKey(value: string): string | null {
  let target = value.trim();
  const embed = WIKI_EMBED_WRAPPER_RE.exec(target);
  if (embed) {
    target = (embed[1] ?? "").trim();
  } else if (target.startsWith("![[") || target.startsWith("[[")) {
    // A plain `[[...]]` link or a malformed embed is not unwrapped by the
    // site's thumbnail path, so it names no asset here either.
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

/**
 * References from the parsed `thumbnail`/`carousel` fields only.
 *
 * Wiki detection is deliberately not widened to parseable frontmatter: a
 * description, comment, or unknown field merely mentioning an image would
 * then count as a reference and could block publishing on an asset nobody
 * displays. When the YAML does not parse there are no fields to scope to,
 * so this falls back to counting wiki embeds anywhere in the raw text
 * (the body scan's over-counting) instead of dropping media references
 * silently; missing a reference is worse than counting too many here.
 */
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
 * the IDs of the articles referencing it. Body wiki embeds and plain
 * `assets/...` mentions count, as do frontmatter mentions; code blocks are
 * not excluded, because missing a reference could delete an image in use.
 *
 * Frontmatter gets two passes: the raw `assets/...` scan over the whole
 * text (kept unchanged for compatibility), plus the parsed `thumbnail`
 * and `carousel` values, which the media pass registers the way the site
 * resolves them — `assets/`-prefixed values verbatim as the R2 key, and
 * bare or `![[...]]`-wrapped names under `assets/`. Plain `[[...]]` links
 * and `|alias` forms the site does not resolve in these fields are not
 * references, and other frontmatter fields' bare or wrapped values are
 * not references either. Unparseable frontmatter falls back to counting
 * wiki embeds in the raw text (see `referencesInMediaFields`).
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
