import { hc, type ClientRequestOptions } from "hono/client";
import { CMS_API_VERSION, CMS_CLIENT_API_VERSION_HEADER } from "./constants";
import type { CmsApiAppType } from "./server";

function mergeClientHeaders(
  headers?: ClientRequestOptions["headers"],
): ClientRequestOptions["headers"] {
  if (typeof headers === "function") {
    return async () => ({
      [CMS_CLIENT_API_VERSION_HEADER]: CMS_API_VERSION,
      ...(await headers()),
    });
  }
  return {
    [CMS_CLIENT_API_VERSION_HEADER]: CMS_API_VERSION,
    ...headers,
  };
}

export function createCmsRpcClient(baseUrl: string, options?: ClientRequestOptions) {
  return hc<CmsApiAppType>(baseUrl, {
    ...options,
    headers: mergeClientHeaders(options?.headers),
  });
}

export type CmsRpcClient = ReturnType<typeof createCmsRpcClient>;
