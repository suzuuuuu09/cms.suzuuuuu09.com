import { draftsDatabaseFromEnv, draftsUnavailableError, readStoreMode } from "../d1/database";
import { createD1DraftStore } from "../d1/draft-store";
import { createGitHubDraftStore } from "../github/draft-store";
import { createHttpGitHubGateway, loadGitHubAppConfigFromEnv } from "../github/http-gateway";
import { readSweepArticles } from "../github/sweep-articles";
import { assetBucketFromEnv, publicAssetBucketFromEnv } from "./buckets-from-env";
import { sweepPublicCopies, type PublicCopySweepDeps } from "./public-copy-sweep";

export async function runPublicCopySweep(
  env: Record<string, unknown>,
  copies: PublicCopySweepDeps["copies"],
): Promise<void> {
  const config = loadGitHubAppConfigFromEnv(env);
  if (!config) {
    return;
  }
  const draftBucket = assetBucketFromEnv(env);
  const publicBucket = publicAssetBucketFromEnv(env);
  if (!draftBucket || !publicBucket) {
    throw new Error("DRAFT_ASSETS and PUBLIC_ASSETS bindings are required to sweep public copies.");
  }
  const db = draftsDatabaseFromEnv(env);
  const gateway = createHttpGitHubGateway(config);
  await sweepPublicCopies({
    publicBucket,
    draftBucket,
    copies,
    readArticles: async () => {
      const mode = await readStoreMode(db);
      if (mode === "frozen") {
        throw draftsUnavailableError("Draft storage is frozen during maintenance.");
      }
      const drafts =
        mode === "github" ? createGitHubDraftStore(gateway) : createD1DraftStore(gateway, db);
      return readSweepArticles(gateway, drafts);
    },
  });
}
