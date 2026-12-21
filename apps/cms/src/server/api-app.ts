import { createCmsApiApp, type CmsApiHandlers } from "@cms/api-contract/server";
import {
  type AccessAuthConfigResolver,
  createAccessAuthHooks,
  loadAccessAuthConfigFromEnv,
} from "./auth/access-jwt";
import { createGitHubArticleHandlers } from "./github/article-store";
import { createHttpGitHubGateway, loadGitHubAppConfigFromEnv } from "./github/http-gateway";
import { readSweepArticles } from "./github/sweep-articles";
import { createMockArticleHandlers } from "./mock/article-store";
import type { AssetBucket } from "./r2/asset-upload";
// The one way to ask for an R2 write reservation (ADR-056, ADR-067). Node-side
// tests mock this module, since its Durable Object binding only exists in a Worker.
import {
  reserveR2Write,
  releaseReservedBytes,
  recordIndexedAsset,
  deleteIndexedAsset,
  listIndexedAssets,
  replaceIndexedScopeAssets,
  protectPublicCopies,
  trackPublicCopy,
  beginPublicCopySweep,
  finishPublicCopySweep,
} from "../../durable-objects/write-coordinator";
import { createLinkTitleFetcher } from "./link-title";
import type { AssetIndexStore } from "./r2/asset-manager";
import type { PublicCopyStore } from "./r2/public-copies";
import { sweepPublicCopies } from "./r2/public-copy-sweep";

export interface CreateCmsServerApiOptions {
  resolveConfig: AccessAuthConfigResolver;
  handlers?: CmsApiHandlers;
}

export function createCmsServerApi({ resolveConfig, handlers }: CreateCmsServerApiOptions) {
  const hooks = createAccessAuthHooks(resolveConfig);
  return createCmsApiApp({
    hooks,
    handlers: handlers ?? createMockArticleHandlers(),
    // Wrapped so the Worker never calls an unbound global fetch (ADR-076).
    fetchLinkTitle: createLinkTitleFetcher((input, init) => fetch(input, init)),
  });
}

let workerApiApp: ReturnType<typeof createCmsServerApi> | undefined;

/**
 * The private draft-asset bucket (ADR-068), read by binding name.
 * An absent or misshapen binding stays undefined so uploads answer 503
 * instead of storing anywhere else; no bucket is created here.
 */
function assetBucketNamedFromEnv(
  env: Record<string, unknown>,
  name: string,
): AssetBucket | undefined {
  const bucket = env[name];
  if (typeof bucket !== "object" || bucket === null) {
    return undefined;
  }
  const candidate = bucket as Partial<AssetBucket>;
  return typeof candidate.put === "function" &&
    typeof candidate.head === "function" &&
    typeof candidate.get === "function"
    ? (bucket as AssetBucket)
    : undefined;
}

export function assetBucketFromEnv(env: Record<string, unknown>): AssetBucket | undefined {
  return assetBucketNamedFromEnv(env, "DRAFT_ASSETS");
}

/**
 * The public bucket publishing copies into (ADR-083), read by binding name.
 * Tests may inject an env without the binding; an absent binding is not an
 * error by itself, only a publish that needs a copy answers 503.
 */
export function publicAssetBucketFromEnv(env: Record<string, unknown>): AssetBucket | undefined {
  return assetBucketNamedFromEnv(env, "PUBLIC_ASSETS");
}

const publicCopies: PublicCopyStore = {
  protect: protectPublicCopies,
  track: trackPublicCopy,
  beginSweep: beginPublicCopySweep,
  finishSweep: finishPublicCopySweep,
};

function createHandlersFromEnv(env: Record<string, unknown>): CmsApiHandlers {
  let config: ReturnType<typeof loadGitHubAppConfigFromEnv>;
  try {
    config = loadGitHubAppConfigFromEnv(env);
  } catch (error) {
    // Thrown from each handler so the API's error handler answers it as JSON.
    const fail = async (): Promise<never> => {
      throw error;
    };
    return {
      listArticles: fail,
      getSyncState: fail,
      getArticle: fail,
      listBacklinks: fail,
      createArticle: fail,
      duplicateArticle: fail,
      updateArticle: fail,
      publishArticle: fail,
      getPublicationCheck: fail,
      getDeployStatus: fail,
      unpublishArticle: fail,
      deleteArticle: fail,
      discardDraft: fail,
      listHistory: fail,
      listVersions: fail,
      getVersion: fail,
      restoreVersion: fail,
      uploadAsset: fail,
      getAsset: fail,
      listAssets: fail,
      listOrphanAssets: fail,
      deleteAsset: fail,
      rebuildAssetIndex: fail,
      getSettings: fail,
      updateSettings: fail,
    };
  }

  // The index lives in the write coordinator's SQLite (ADR-072).
  const assetIndex: AssetIndexStore = {
    record: (entry) => recordIndexedAsset(entry),
    remove: (key, scope) => deleteIndexedAsset(key, scope),
    list: (filter) => listIndexedAssets(filter),
    replaceScope: (scope, entries) => replaceIndexedScopeAssets(scope, entries),
  };
  const publicBucket = publicAssetBucketFromEnv(env);
  const assetUpload = {
    bucket: assetBucketFromEnv(env),
    publicStorage: publicBucket ? { bucket: publicBucket, copies: publicCopies } : undefined,
    reserveR2Write,
    releaseReservedBytes,
    recordAsset: recordIndexedAsset,
    assetIndex,
  };
  return config
    ? createGitHubArticleHandlers(createHttpGitHubGateway(config), { assetUpload })
    : createMockArticleHandlers({ assetUpload });
}

function getWorkerApiApp(env: Record<string, unknown>) {
  if (!workerApiApp) {
    workerApiApp = createCmsServerApi({
      resolveConfig: (c) => loadAccessAuthConfigFromEnv((c.env ?? {}) as Record<string, unknown>),
      handlers: createHandlersFromEnv(env),
    });
  }
  return workerApiApp;
}

/**
 * Removes unused CMS-owned public copies (ADR-108). Nothing calls this in
 * production yet: a Cron Trigger blocks the CI deploy (ADR-110).
 * Skips when GitHub is not configured, and throws when GitHub is configured
 * without both R2 bindings so a misconfiguration fails loudly.
 */
export async function runPublicCopySweep(env: Record<string, unknown>): Promise<void> {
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
    copies: publicCopies,
    readArticles: () => readSweepArticles(gateway),
  });
}

export function handleCmsApiRequest(
  request: Request,
  env: Record<string, unknown>,
  executionCtx?: unknown,
): Response | Promise<Response> {
  return getWorkerApiApp(env).fetch(request, env, executionCtx as never);
}
