import type { CmsRpcClient } from "@cms/api-contract/client";
import {
  type ArticleDocument,
  type ArticleVersion,
  checkDraftFrontmatter,
  getArticleTypeFromId,
} from "@cms/api-contract/schemas";
import { describeThrownError, formatApiErrorDisplay } from "@/lib/api-error-display";
import { parseApiErrorResponse } from "@/lib/sync-polling";

export type RestoreResult =
  | { kind: "restored"; doc: ArticleDocument }
  /** The article is no longer what the user compared the version with. */
  | { kind: "moved" }
  | { kind: "failed"; message: string };

/** `current` is what the restore replaces; `null` when no article has this ID (ADR-061). */
export async function requestRestore(
  client: CmsRpcClient,
  version: ArticleVersion,
  current: { revision: string; frontmatterRaw: string; isPublishedOnMain: boolean } | null,
): Promise<RestoreResult> {
  // The API refuses the same text; checking here names the field in the message.
  const type = getArticleTypeFromId(version.id);
  const [issue] = type
    ? checkDraftFrontmatter(
        type,
        version.frontmatterRaw,
        current?.frontmatterRaw,
        current?.isPublishedOnMain,
      )
    : [];
  if (issue) {
    return {
      kind: "failed",
      message: `この版は復元できません（${issue.field ?? "YAML"}：${issue.message}）。`,
    };
  }

  try {
    const res = await client.api.articles.restore.$post({
      json: { id: version.id, revision: current?.revision ?? null, commit: version.commit },
    });
    if (res.ok) {
      return { kind: "restored", doc: (await res.json()).data };
    }

    const parsed = await parseApiErrorResponse(res);
    if (parsed.code === "REVISION_CONFLICT") {
      return { kind: "moved" };
    }
    if (parsed.code === "NOT_FOUND") {
      return {
        kind: "failed",
        message: "記事または版が見つかりません。再読み込みしてから、もう一度復元してください。",
      };
    }
    return { kind: "failed", message: formatApiErrorDisplay(parsed) };
  } catch (error) {
    return { kind: "failed", message: describeThrownError(error) };
  }
}
