import type { CmsApiHandlers } from "@cms/api-contract/server";
import { type DraftsDatabase, draftsUnavailableError, readStoreMode } from "./d1/database";
import { createD1DraftStore } from "./d1/draft-store";
import { createMainJobs } from "./d1/jobs";
import {
  createArticleHandlers,
  createGitHubArticleHandlers,
  type GitHubArticleStoreOptions,
} from "./github/article-store";
import type { GitHubGateway } from "./github/gateway";
import { createModeSwitchedHandlers } from "./mode-switch";

export function createArticleStoreHandlers(
  gateway: GitHubGateway,
  db: DraftsDatabase,
  options: Omit<GitHubArticleStoreOptions, "assertWritable"> = {},
): CmsApiHandlers {
  const readMode = () => readStoreMode(db);
  const jobs = createMainJobs(gateway, db, { sleep: options.sleep });

  const github = createGitHubArticleHandlers(gateway, {
    ...options,
    assertWritable: async () => {
      if ((await readMode()) !== "github") {
        throw draftsUnavailableError("Draft storage mode changed from github.");
      }
    },
  });

  const d1 = createArticleHandlers(gateway, createD1DraftStore(gateway, db, options), options);

  return createModeSwitchedHandlers(readMode, jobs.settle, { github, d1 });
}
