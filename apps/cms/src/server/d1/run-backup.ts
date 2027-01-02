import { createHttpGitHubGateway, loadGitHubAppConfigFromEnv } from "../github/http-gateway";
import { backUpDrafts } from "./backup";
import { draftsDatabaseFromEnv } from "./database";

export async function runD1Backup(env: Record<string, unknown>): Promise<void> {
  const config = loadGitHubAppConfigFromEnv(env);
  if (!config) {
    return;
  }

  const summary = await backUpDrafts(createHttpGitHubGateway(config), draftsDatabaseFromEnv(env));
  if (summary === null) {
    return;
  }

  const counts = `drafts=${summary.drafts} versions=${summary.versions} added=${summary.added} pending=${summary.pending}`;
  if (summary.pending > 0) {
    console.error(`d1-backup is incomplete; the rest is saved tomorrow. ${counts}`);
  } else {
    console.log(`d1-backup saved ${counts}`);
  }
}
