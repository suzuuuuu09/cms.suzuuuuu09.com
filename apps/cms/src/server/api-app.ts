import { createCmsApiApp, type CmsApiHandlers } from "@cms/api-contract/server";
import {
  type AccessAuthConfigResolver,
  createAccessAuthHooks,
  loadAccessAuthConfigFromEnv,
} from "./auth/access-jwt";
import { createArticleStoreHandlers } from "./article-store";
import { type DraftsDatabase, draftsDatabaseFromEnv } from "./d1/database";
import { createHttpGitHubGateway, loadGitHubAppConfigFromEnv } from "./github/http-gateway";
import { createMockArticleHandlers } from "./mock/article-store";
import { assetBucketFromEnv, publicAssetBucketFromEnv } from "./r2/buckets-from-env";
import {
  reserveR2Write,
  releaseReservedBytes,
  recordIndexedAsset,
  deleteIndexedAsset,
  listIndexedAssets,
  replaceIndexedScopeAssets,
  protectPublicCopies,
  trackPublicCopy,
} from "../../durable-objects/write-coordinator";
import { createLinkTitleFetcher } from "./link-title";
import type { AssetIndexStore } from "./r2/asset-manager";
import type { PublicStorage } from "./r2/publication-assets";

export interface CreateCmsServerApiOptions {
  resolveConfig: AccessAuthConfigResolver;
  handlers?: CmsApiHandlers;
}

export function createCmsServerApi({ resolveConfig, handlers }: CreateCmsServerApiOptions) {
  const hooks = createAccessAuthHooks(resolveConfig);
  return createCmsApiApp({
    hooks,
    handlers: handlers ?? createMockArticleHandlers(),
    fetchLinkTitle: createLinkTitleFetcher((input, init) => fetch(input, init)),
  });
}

let workerApiApp: ReturnType<typeof createCmsServerApi> | undefined;

const publicCopies: PublicStorage["copies"] = {
  protect: protectPublicCopies,
  track: trackPublicCopy,
};

function createFailingHandlers(error: unknown): CmsApiHandlers {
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

function createHandlersFromEnv(env: Record<string, unknown>): CmsApiHandlers {
  let config: ReturnType<typeof loadGitHubAppConfigFromEnv>;
  try {
    config = loadGitHubAppConfigFromEnv(env);
  } catch (error) {
    return createFailingHandlers(error);
  }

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
  if (!config) {
    return createMockArticleHandlers({ assetUpload });
  }

  let db: DraftsDatabase;
  try {
    db = draftsDatabaseFromEnv(env);
  } catch (error) {
    return createFailingHandlers(error);
  }

  return createArticleStoreHandlers(createHttpGitHubGateway(config), db, { assetUpload });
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

export function handleCmsApiRequest(
  request: Request,
  env: Record<string, unknown>,
  executionCtx?: unknown,
): Response | Promise<Response> {
  return getWorkerApiApp(env).fetch(request, env, executionCtx as never);
}
