import type { CmsApiHandlers } from "@cms/api-contract/server";
import { draftsUnavailableError, type StoreMode } from "./d1/database";

export function createModeSwitchedHandlers(
  readMode: () => Promise<StoreMode>,
  settleJobs: (articleId?: string) => Promise<void>,
  { github, d1 }: { github: CmsApiHandlers; d1: CmsApiHandlers },
): CmsApiHandlers {
  async function selectHandlers(settle?: { articleId?: string }): Promise<CmsApiHandlers> {
    const mode = await readMode();
    if (mode === "github") {
      return github;
    }
    if (settle) {
      await settleJobs(settle.articleId);
    }
    if (mode === "d1") {
      return d1;
    }
    throw draftsUnavailableError("Draft storage is frozen during maintenance.");
  }

  return {
    async listArticles(principal, query) {
      return (await selectHandlers()).listArticles(principal, query);
    },
    async getSyncState(principal) {
      return (await selectHandlers({})).getSyncState(principal);
    },
    async getArticle(principal, query) {
      return (await selectHandlers()).getArticle(principal, query);
    },
    async listBacklinks(principal, query) {
      return (await selectHandlers()).listBacklinks(principal, query);
    },
    async createArticle(principal, input) {
      return (await selectHandlers({})).createArticle(principal, input);
    },
    async duplicateArticle(principal, input) {
      return (await selectHandlers({})).duplicateArticle(principal, input);
    },
    async updateArticle(principal, input) {
      return (await selectHandlers({ articleId: input.id })).updateArticle(principal, input);
    },
    async publishArticle(principal, input) {
      return (await selectHandlers({ articleId: input.id })).publishArticle(principal, input);
    },
    async getPublicationCheck(principal, query) {
      return (await selectHandlers()).getPublicationCheck(principal, query);
    },
    getDeployStatus(principal, query) {
      return github.getDeployStatus(principal, query);
    },
    async unpublishArticle(principal, input) {
      return (await selectHandlers({ articleId: input.id })).unpublishArticle(principal, input);
    },
    async deleteArticle(principal, input) {
      return (await selectHandlers({ articleId: input.id })).deleteArticle(principal, input);
    },
    async discardDraft(principal, input) {
      return (await selectHandlers({ articleId: input.id })).discardDraft(principal, input);
    },
    async listHistory(principal, query) {
      return (await selectHandlers()).listHistory(principal, query);
    },
    async listVersions(principal, query) {
      return (await selectHandlers()).listVersions(principal, query);
    },
    async getVersion(principal, query) {
      return (await selectHandlers()).getVersion(principal, query);
    },
    async restoreVersion(principal, input) {
      return (await selectHandlers({ articleId: input.id })).restoreVersion(principal, input);
    },
    async uploadAsset(principal, input) {
      return (await selectHandlers()).uploadAsset(principal, input);
    },
    getAsset(principal, query) {
      return github.getAsset(principal, query);
    },
    listAssets(principal, query) {
      return github.listAssets(principal, query);
    },
    async listOrphanAssets(principal) {
      return (await selectHandlers()).listOrphanAssets(principal);
    },
    async deleteAsset(principal, query) {
      return (await selectHandlers()).deleteAsset(principal, query);
    },
    rebuildAssetIndex(principal) {
      return github.rebuildAssetIndex(principal);
    },
    getSettings(principal) {
      return github.getSettings(principal);
    },
    updateSettings(principal, input) {
      return github.updateSettings(principal, input);
    },
  };
}
