import { createCmsApiApp, type CmsApiHandlers } from "@cms/api-contract/server";
import {
  type AccessAuthConfigResolver,
  createAccessAuthHooks,
  loadAccessAuthConfigFromEnv,
} from "./auth/access-jwt";
import { createGitHubArticleHandlers } from "./github/article-store";
import { createHttpGitHubGateway, loadGitHubAppConfigFromEnv } from "./github/http-gateway";
import { createMockArticleHandlers } from "./mock/article-store";

export interface CreateCmsServerApiOptions {
  resolveConfig: AccessAuthConfigResolver;
  handlers?: CmsApiHandlers;
}

export function createCmsServerApi({ resolveConfig, handlers }: CreateCmsServerApiOptions) {
  const hooks = createAccessAuthHooks(resolveConfig);
  return createCmsApiApp({
    hooks,
    handlers: handlers ?? createMockArticleHandlers(),
  });
}

let workerApiApp: ReturnType<typeof createCmsServerApi> | undefined;

/** GitHub when its variables are set, the mock store when none are (ADR-059). */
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
      discardDraft: fail,
      listHistory: fail,
      listVersions: fail,
      getVersion: fail,
      restoreVersion: fail,
    };
  }

  return config
    ? createGitHubArticleHandlers(createHttpGitHubGateway(config))
    : createMockArticleHandlers();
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
