import {
  ASSET_KEY_RE,
  extractReferencedAssetKeys,
  type ReferencingArticle,
} from "@cms/api-contract/assets";
import { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { AssetBucket } from "./asset-upload";
import type { AssetScope, IndexedAsset } from "./asset-index";
import type { R2Write, ReservationResult } from "./write-ledger";
import { invalidAssetKeyError, storageUnavailable } from "./asset-errors";

export interface AssetIndexStore {
  record(entry: IndexedAsset): Promise<void> | void;
  remove(key: string, scope: AssetScope): Promise<void> | void;
  list(filter?: { scope?: AssetScope; query?: string }): Promise<IndexedAsset[]> | IndexedAsset[];
  replaceScope(scope: AssetScope, entries: IndexedAsset[]): Promise<void> | void;
}

export interface AssetManagerDeps {
  bucket?: AssetBucket;
  reserveR2Write: (write: R2Write) => Promise<ReservationResult>;
  assetIndex: AssetIndexStore;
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

function entryId(scope: AssetScope, key: string): string {
  return `${scope}:${key}`;
}

export function createInMemoryAssetIndex(): AssetIndexStore {
  const entries = new Map<string, IndexedAsset>();
  return {
    record(entry: IndexedAsset): void {
      entries.set(entryId(entry.scope, entry.key), { ...entry });
    },
    remove(key: string, scope: AssetScope): void {
      entries.delete(entryId(scope, key));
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
      for (const [id, entry] of entries) {
        if (entry.scope === scope) {
          entries.delete(id);
        }
      }
      for (const entry of replacements) {
        entries.set(entryId(scope, entry.key), { ...entry, scope });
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
    async listAssets(input: ListAssetsInput = {}): Promise<IndexedAsset[]> {
      return deps.assetIndex.list({ scope: input.scope, query: input.q });
    },

    async listOrphanAssets(): Promise<IndexedAsset[]> {
      const [indexed, references] = await Promise.all([
        deps.assetIndex.list({ scope: "draft" }),
        loadReferences(),
      ]);
      return indexed.filter((entry) => !references.has(entry.key));
    },

    async deleteAsset({ key }: { key: string }): Promise<{ deleted: true; key: string }> {
      if (!ASSET_KEY_RE.test(key)) {
        throw invalidAssetKeyError();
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
      await deps.assetIndex.remove(key, "draft");
      return { deleted: true, key };
    },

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
          if (!ASSET_KEY_RE.test(object.key)) {
            continue;
          }
          entries.push({
            key: object.key,
            scope: "draft",
            size: object.size,
            contentType:
              object.httpMetadata?.contentType ||
              object.contentType ||
              (object.key.endsWith(".mp4") ? "video/mp4" : "image/webp"),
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
