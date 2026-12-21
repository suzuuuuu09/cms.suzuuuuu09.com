import type { AssetBucket } from "./asset-upload";
import {
  SWEEP_DELETE_MARGIN_MS,
  SWEEP_LIMIT,
  type PublicCopyStore,
  type SweepResult,
} from "./public-copies";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface SweepArticle {
  /** False only for drafts or main articles whose frontmatter explicitly says `isPublish: false`. */
  isPublic: boolean;
  text: string;
}

export interface PublicCopySweepDeps {
  publicBucket: AssetBucket;
  draftBucket: AssetBucket;
  copies: Pick<PublicCopyStore, "beginSweep" | "finishSweep">;
  /** Main and draft texts; must throw rather than return a partial list. */
  readArticles: () => Promise<SweepArticle[]>;
  now?: () => number;
}

function fileNameOf(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

/**
 * Deletes tracked public asset copies that no public article references
 * anymore (ADR-108). Leases are acquired before reading articles so a
 * concurrent publish cannot slip in between the scan and the delete.
 */
export async function sweepPublicCopies(deps: PublicCopySweepDeps): Promise<SweepResult[]> {
  if (!deps.publicBucket.delete) {
    throw new Error("The public asset bucket does not support delete.");
  }
  const deletePublic = deps.publicBucket.delete.bind(deps.publicBucket);
  const now = deps.now ?? Date.now;

  const { tracked, claims } = await deps.copies.beginSweep(SWEEP_LIMIT);
  if (tracked.length === 0) {
    return [];
  }

  const articles = await deps.readArticles();
  const publicArticles = articles.filter((article) => article.isPublic);
  const nonPublicArticles = articles.filter((article) => !article.isPublic);
  const claimByKey = new Map(claims.map((claim) => [claim.key, claim]));

  const results: SweepResult[] = [];
  for (const key of tracked) {
    const fileName = fileNameOf(key);
    const claim = claimByKey.get(key);

    if (publicArticles.some((article) => article.text.includes(fileName))) {
      results.push({ key, outcome: "in-use", claim });
      continue;
    }

    if (!claim) {
      results.push({ key, outcome: "unused" });
      continue;
    }

    try {
      const publicHead = await deps.publicBucket.head(key);
      if (publicHead === null) {
        console.log(`public-copy-sweep deleted ${key} (already absent in PUBLIC_ASSETS)`);
        results.push({ key, outcome: "deleted", claim });
        continue;
      }

      const publicSha256 = publicHead.customMetadata?.sha256;
      if (typeof publicSha256 !== "string" || !SHA256_HEX_RE.test(publicSha256)) {
        console.log(`public-copy-sweep not-ours ${key} (missing or invalid sha256 metadata)`);
        results.push({ key, outcome: "not-ours", claim });
        continue;
      }

      if (nonPublicArticles.some((article) => article.text.includes(fileName))) {
        const draftHead = await deps.draftBucket.head(key);
        if (draftHead?.customMetadata?.sha256 !== publicSha256) {
          console.log(
            `public-copy-sweep kept-last-copy ${key} (referenced by non-public article and missing matching draft copy)`,
          );
          results.push({ key, outcome: "kept-last-copy", claim });
          continue;
        }
      }

      if (now() >= claim.until - SWEEP_DELETE_MARGIN_MS) {
        console.error(`public-copy-sweep failed ${key} (lease margin elapsed before delete)`);
        results.push({ key, outcome: "failed", claim });
        continue;
      }

      await deletePublic(key);
      console.log(`public-copy-sweep deleted ${key}`);
      results.push({ key, outcome: "deleted", claim });
    } catch (error) {
      console.error(`public-copy-sweep failed ${key}`, error);
      results.push({ key, outcome: "failed", claim });
    }
  }

  await deps.copies.finishSweep(results);
  return results;
}
