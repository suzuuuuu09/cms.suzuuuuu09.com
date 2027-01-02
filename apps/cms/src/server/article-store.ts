import { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiHandlers } from "@cms/api-contract/server";
import { type DraftsDatabase, draftsUnavailableError, readStoreMode } from "./d1/database";
import { createD1DraftStore } from "./d1/draft-store";
import {
  createArticleHandlers,
  createGitHubArticleHandlers,
  type GitHubArticleStoreOptions,
} from "./github/article-store";
import type { GitHubGateway } from "./github/gateway";
import { createModeSwitchedHandlers } from "./mode-switch";

async function refuseBeforeCopyingAssets(): Promise<never> {
  throw new CmsApiHttpError(
    501,
    "NOT_IMPLEMENTED",
    "Publishing and deleting with D1 draft storage are not implemented yet.",
  );
}

export function createArticleStoreHandlers(
  gateway: GitHubGateway,
  db: DraftsDatabase,
  options: Omit<GitHubArticleStoreOptions, "assertWritable"> = {},
): CmsApiHandlers {
  const readMode = () => readStoreMode(db);

  const github = createGitHubArticleHandlers(gateway, {
    ...options,
    assertWritable: async () => {
      if ((await readMode()) !== "github") {
        throw draftsUnavailableError("Draft storage mode changed from github.");
      }
    },
  });

  const d1: CmsApiHandlers = {
    ...createArticleHandlers(gateway, createD1DraftStore(gateway, db, options), options),
    publishArticle: refuseBeforeCopyingAssets,
    deleteArticle: refuseBeforeCopyingAssets,
  };

  return createModeSwitchedHandlers(readMode, { github, d1 });
}
