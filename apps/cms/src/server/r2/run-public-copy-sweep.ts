import { createHttpGitHubGateway, loadGitHubAppConfigFromEnv } from "../github/http-gateway";
import { readSweepArticles } from "../github/sweep-articles";
import { assetBucketFromEnv, publicAssetBucketFromEnv } from "./buckets-from-env";
import { sweepPublicCopies, type PublicCopySweepDeps } from "./public-copy-sweep";

/**
 * Removes unused CMS-owned public copies (ADR-108).
 * Skips when GitHub is not configured, and throws when GitHub is configured
 * without both R2 bindings so a misconfiguration fails loudly.
 */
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
  const gateway = createHttpGitHubGateway(config);
  await sweepPublicCopies({
    publicBucket,
    draftBucket,
    copies,
    readArticles: () => readSweepArticles(gateway),
  });
}
