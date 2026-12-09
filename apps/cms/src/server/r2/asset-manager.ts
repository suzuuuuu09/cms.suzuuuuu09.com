// Draft-asset index reads, orphan checks, guarded deletion, and index
// rebuilds (ADR-072). Listing reads only the SQLite index (ADR-056); R2 is
// touched only to delete one confirmed orphan or to walk pages on rebuild,
// and every rebuild page reserves its Class A operation first (ADR-056/067).
import { CmsApiHttpError } from "@cms/api-contract/schemas";
import { ASSET_KEY_RE, type AssetBucket } from "./asset-upload";
import type { AssetScope, IndexedAsset } from "./asset-index";
import type { R2Write, ReservationResult } from "./write-ledger";

/** The index surface the manager needs; the Durable Object and the mock both fit. */
export interface AssetIndexStore {
  record(entry: IndexedAsset): Promise<void> | void;
  remove(key: string): Promise<void> | void;
  list(filter?: { scope?: AssetScope; query?: string }): Promise<IndexedAsset[]> | IndexedAsset[];
  replaceScope(scope: AssetScope, entries: IndexedAsset[]): Promise<void> | void;
}

export interface ReferencingArticle {
  id: string;
  body: string;
  frontmatterRaw: string;
}

export interface AssetManagerDeps {
  bucket?: AssetBucket;
  reserveR2Write: (write: R2Write) => Promise<ReservationResult>;
  assetIndex: AssetIndexStore;
  /** Every current article text (main and each draft), read without writing. */
  loadAllArticles: () => Promise<ReferencingArticle[]>;
  now?: () => number;
}

export interface ListAssetsInput {
  scope?: AssetScope;
  q?: string;
}

export interface RebuildAssetIndexResult {
  scope: "draft";
  count: number;
  pages: number;
}

function storageUnavailable(message: string, hint: string, reason?: string): CmsApiHttpError {
  return new CmsApiHttpError(503, "ASSET_STORAGE_UNAVAILABLE", message, {
    hint,
    ...(reason !== undefined ? { details: { reason } } : {}),
  });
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

/**
 * Every `assets/<basename>` key referenced by the given articles, mapped to
 * the IDs of the articles referencing it. Body wiki embeds and plain
 * `assets/...` mentions count, as do frontmatter mentions; code blocks are
 * not excluded, because missing a reference could delete an image in use.
 */
export function extractReferencedAssetKeys(articles: ReferencingArticle[]): Map<string, string[]> {
  const references = new Map<string, string[]>();
  for (const article of articles) {
    referencesInText(article.body, article.id, references, true);
    referencesInText(article.frontmatterRaw, article.id, references, false);
  }
  return references;
}

function uploadedAtOf(uploaded: Date | string | number | undefined, fallback: number): number {
  if (uploaded instanceof Date) {
    return uploaded.getTime();
  }
  if (typeof uploaded === "number" && Number.isFinite(uploaded)) {
    return Math.trunc(uploaded);
  }
  if (typeof uploaded === "string") {
    const parsed = Date.parse(uploaded);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

/** In-memory index for tests and stores without a Durable Object binding. */
export function createInMemoryAssetIndex(): AssetIndexStore {
  const entries = new Map<string, IndexedAsset>();
  return {
    record(entry: IndexedAsset): void {
      entries.set(entry.key, { ...entry });
    },
    remove(key: string): void {
      entries.delete(key);
    },
    list(filter: { scope?: AssetScope; query?: string } = {}): IndexedAsset[] {
      const query = filter.query?.toLowerCase();
      return [...entries.values()]
        .filter((entry) => filter.scope === undefined || entry.scope === filter.scope)
        .filter(
          (entry) => query === undefined || query === "" || entry.key.toLowerCase().includes(query),
        )
        .sort((a, b) => b.uploadedAt - a.uploadedAt || a.key.localeCompare(b.key))
        .map((entry) => ({ ...entry }));
    },
    replaceScope(scope: AssetScope, replacements: IndexedAsset[]): void {
      for (const [key, entry] of entries) {
        if (entry.scope === scope) {
          entries.delete(key);
        }
      }
      for (const entry of replacements) {
        entries.set(entry.key, { ...entry, scope });
      }
    },
  };
}

export function createAssetManager(deps: AssetManagerDeps) {
  const now = deps.now ?? Date.now;

  async function loadReferences(): Promise<Map<string, string[]>> {
    return extractReferencedAssetKeys(await deps.loadAllArticles());
  }

  return {
    /** Index only: neither R2 nor GitHub is called (ADR-056, ADR-072). */
    async listAssets(input: ListAssetsInput = {}): Promise<IndexedAsset[]> {
      return deps.assetIndex.list({ scope: input.scope, query: input.q });
    },

    /**
     * Draft-indexed assets no current article references. History refs are
     * never scanned, so an image only a discarded draft used reads as orphan.
     */
    async listOrphanAssets(): Promise<IndexedAsset[]> {
      const [indexed, references] = await Promise.all([
        deps.assetIndex.list({ scope: "draft" }),
        loadReferences(),
      ]);
      return indexed.filter((entry) => !references.has(entry.key));
    },

    /**
     * Deletes one orphan's body and index row. Referenced keys are refused
     * with the referencing article IDs so nothing in use is removed, and
     * `idempotency/assets/...` records are never touched.
     */
    async deleteAsset({ key }: { key: string }): Promise<{ deleted: true; key: string }> {
      if (!ASSET_KEY_RE.test(key)) {
        throw new CmsApiHttpError(
          400,
          "VALIDATION_ERROR",
          "The asset key is not one an upload created.",
          {
            hint: "Use the key returned by an upload, such as assets/<slug>-<timestamp>.webp.",
          },
        );
      }

      const bucket = deps.bucket;
      if (!bucket?.delete) {
        throw storageUnavailable(
          "The draft asset storage is not configured for deletion.",
          "Configure the private R2 binding for draft assets before deleting an image.",
        );
      }

      const references = await loadReferences();
      const referencedBy = references.get(key);
      if (referencedBy && referencedBy.length > 0) {
        throw new CmsApiHttpError(
          409,
          "ASSET_IN_USE",
          `Asset '${key}' is still referenced by ${referencedBy.length} article(s).`,
          {
            hint: "Remove the references from those articles before deleting the image.",
            details: { referencedBy },
          },
        );
      }

      await bucket.delete(key);
      await deps.assetIndex.remove(key);
      return { deleted: true, key };
    },

    /**
     * Rebuilds the draft scope from `bucket.list` pages. Each page reserves
     * one Class A operation before the call; a refusal or failure stops the
     * walk and leaves the existing index untouched. The scope is replaced
     * only after the final page (`truncated === false`) succeeds.
     */
    async rebuildAssetIndex(): Promise<RebuildAssetIndexResult> {
      const bucket = deps.bucket;
      if (!bucket?.list) {
        throw storageUnavailable(
          "The draft asset storage is not configured for listing.",
          "Configure the private R2 binding for draft assets before rebuilding the index.",
        );
      }

      const entries: IndexedAsset[] = [];
      let pages = 0;
      let cursor: string | undefined;

      for (;;) {
        let reservation: ReservationResult;
        try {
          reservation = await deps.reserveR2Write({ bytes: 0, classAOperations: 1 });
        } catch {
          throw storageUnavailable(
            "The R2 list could not be reserved.",
            "Retry later; the existing index was not changed.",
            "usage-unavailable",
          );
        }
        if (!reservation.ok) {
          throw storageUnavailable(
            "The R2 list was refused before it could exceed the free tier.",
            "Retry later or free up R2 usage; the existing index was not changed.",
            reservation.reason,
          );
        }

        const page = await bucket.list({ prefix: "assets/", cursor });
        pages += 1;
        for (const object of page.objects) {
          // Only keys an upload creates belong in the index; everything else
          // under the prefix stays out of the draft scope.
          if (!ASSET_KEY_RE.test(object.key)) {
            continue;
          }
          entries.push({
            key: object.key,
            scope: "draft",
            size: object.size,
            contentType: object.httpMetadata?.contentType || object.contentType || "image/webp",
            uploadedAt: uploadedAtOf(object.uploaded, now()),
          });
        }

        if (!page.truncated) {
          break;
        }
        if (!page.cursor) {
          throw storageUnavailable(
            "The R2 list stopped without a cursor to continue from.",
            "Retry the rebuild later; the existing index was not changed.",
            "list-incomplete",
          );
        }
        cursor = page.cursor;
      }

      await deps.assetIndex.replaceScope("draft", entries);
      return { scope: "draft", count: entries.length, pages };
    },
  };
}
