// Pure upload-size decisions shared by the Web editor and the CLI
// (ADR-047, ADR-068, ADR-070, ADR-077). Kept free of browser and Bun APIs
// so both sides apply exactly the same rules.
import { readFrontmatter } from "./frontmatter";
import { DEFAULT_CMS_SETTINGS } from "./settings";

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
 * ADR-070: an original WebP that needs no shrink goes up unchanged; every
 * other image is converted, even when the result would be larger than the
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
 * serve (ADR-068, ADR-069; `.mp4` added by ADR-080).
 */
export const ASSET_KEY_RE = /^assets\/[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]+\.(?:webp|mp4)$/;

export interface ReferencingArticle {
  id: string;
  body: string;
  frontmatterRaw: string;
}

const WIKI_EMBED_RE = /!\[\[([^\]\r\n]+)\]\]/g;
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
      const basename = target
        .slice(target.lastIndexOf("/") + 1)
        .trim()
        .replace(/\.+$/, "");
      if (basename) {
        addReference(references, `assets/${basename}`, articleId);
      }
    }
  }
  for (const match of text.matchAll(ASSETS_REFERENCE_RE)) {
    // A sentence-final period is punctuation, not part of the filename.
    const filename = match[1]?.replace(/\.+$/, "");
    if (filename) {
      addReference(references, `assets/${filename}`, articleId);
    }
  }
}

const WIKI_EMBED_WRAPPER_RE = /^!\[\[([^\]]*)\]\]$/;
const WIKI_LINK_WRAPPER_RE = /^\[\[([^\]]*)\]\]$/;

/**
 * Normalizes one `thumbnail`/`carousel` value to a bare filename.
 *
 * Product articles write these fields as a bare name, an `assets/...` path,
 * or a wiki embed/link, and the published site resolves all three forms to
 * `/assets/<basename>`; only that flat basename names a draft key. Anything
 * still carrying a path (or `..`) after the `assets/` prefix is dropped
 * instead of guessed at, because a guessed key could protect the wrong
 * asset or invent one that blocks publishing.
 */
function mediaFieldBasename(value: string): string | null {
  let target = value.trim();
  const embed = WIKI_EMBED_WRAPPER_RE.exec(target);
  const link = embed ? null : WIKI_LINK_WRAPPER_RE.exec(target);
  const inner = embed?.[1] ?? link?.[1];
  if (inner !== undefined) {
    // Same `|alias`/`|width` drop as the body wiki-embed scan above.
    target = (inner.split("|", 1)[0] ?? "").trim();
  } else if (target.startsWith("![[") || target.startsWith("[[")) {
    // A malformed wrapper is not a filename; registering it verbatim would
    // invent a key no upload created.
    return null;
  }
  if (target.startsWith("assets/")) {
    target = target.slice("assets/".length).trim();
  }
  if (!target || target === "." || target.includes("/") || target.includes("..")) {
    return null;
  }
  if (target.includes("[") || target.includes("]") || target.includes("\\")) {
    return null;
  }
  return target;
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
 * Wiki detection is deliberately not widened to the whole frontmatter: a
 * description, comment, or unknown field merely mentioning an image would
 * then count as a reference and could block publishing on an asset nobody
 * displays. Unparseable frontmatter skips this step silently; the raw
 * `assets/...` scan still applies, so compatibility is unchanged there.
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
    return;
  }
  if (!fields.ok) {
    return;
  }
  const values = [
    ...(typeof fields.fields.thumbnail === "string" ? [fields.fields.thumbnail] : []),
    ...stringsOf(fields.fields.carousel),
  ];
  for (const value of values) {
    const basename = mediaFieldBasename(value);
    if (basename) {
      addReference(references, `assets/${basename}`, articleId);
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
 * text (kept for compatibility), plus the parsed `thumbnail` and
 * `carousel` values, whose bare and wiki-wrapped forms the site resolves
 * to `assets/<basename>` but the raw scan cannot see. Other frontmatter
 * fields' bare or wiki-wrapped values are not references.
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
