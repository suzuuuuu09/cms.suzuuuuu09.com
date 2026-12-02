import { createCmsApiApp, type CmsApiHandlers } from "@cms/api-contract/server";
import {
  type AccessAuthConfigResolver,
  createAccessAuthHooks,
  loadAccessAuthConfigFromEnv,
} from "./auth/access-jwt";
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

function getWorkerApiApp() {
  if (!workerApiApp) {
    workerApiApp = createCmsServerApi({
      resolveConfig: (c) => loadAccessAuthConfigFromEnv((c.env ?? {}) as Record<string, unknown>),
    });
  }
  return workerApiApp;
}

export function handleCmsApiRequest(
  request: Request,
  env: Record<string, unknown>,
  executionCtx?: unknown,
): Response | Promise<Response> {
  return getWorkerApiApp().fetch(request, env, executionCtx as never);
}
