import type { CmsRpcClient } from "@cms/api-contract/client";
import { type ArticleDocument, checkDraftFrontmatter } from "@cms/api-contract/schemas";
import { tryArticleLock } from "@/lib/article-lock";
import { loadPendingConflict, mergeOnResume } from "@/lib/article-merge";
import {
  type ArticleContent,
  clearUnsyncedChange,
  differsFromRemote,
  loadUnsyncedChange,
  type RemoteArticle,
  recordEdit,
  resumeArticle,
  SAVE_TIMEOUT_MS,
  type SendingSnapshot,
  stripSendingAutosave,
} from "@/lib/unsynced-changes";

async function patchArticle(
  client: CmsRpcClient,
  articleId: string,
  sending: SendingSnapshot,
): Promise<ArticleDocument | null> {
  const patchRes = await client.api.articles.item.$patch(
    {
      json: {
        id: articleId,
        revision: sending.revision,
        body: sending.body,
        frontmatterRaw: sending.frontmatterRaw,
        ...(sending.autosave ? { autosave: true } : {}),
      },
    },
    { init: { signal: AbortSignal.timeout(SAVE_TIMEOUT_MS) } },
  );
  if (!patchRes.ok) {
    return null;
  }
  return (await patchRes.json()).data;
}

function hasFrontmatterIssue(
  doc: ArticleDocument,
  frontmatterRaw: string,
  remoteFrontmatterRaw: string,
): boolean {
  return (
    checkDraftFrontmatter(doc.type, frontmatterRaw, remoteFrontmatterRaw, doc.status !== "draft")
      .length > 0
  );
}

async function sendContent(
  client: CmsRpcClient,
  articleId: string,
  doc: ArticleDocument,
  content: ArticleContent,
  remote: RemoteArticle,
  autosave: boolean,
): Promise<ArticleDocument | null> {
  if (hasFrontmatterIssue(doc, content.frontmatterRaw, remote.frontmatterRaw)) {
    return null;
  }

  const sending: SendingSnapshot = {
    body: content.body,
    frontmatterRaw: content.frontmatterRaw,
    revision: remote.revision,
    ...(autosave ? { autosave: true as const } : {}),
  };
  await recordEdit(
    articleId,
    content,
    remote,
    remote.revision,
    { body: remote.body, frontmatterRaw: remote.frontmatterRaw },
    sending,
    autosave,
  );

  const savedDoc = await patchArticle(client, articleId, sending);
  if (!savedDoc) {
    return null;
  }

  await clearUnsyncedChange(articleId);
  return savedDoc;
}

export async function sendUnsentArticle(
  client: CmsRpcClient,
  articleId: string,
): Promise<ArticleDocument | null> {
  const release = await tryArticleLock(articleId);
  if (!release) {
    return null;
  }

  try {
    const local = await loadUnsyncedChange(articleId);
    if (!local) {
      return null;
    }

    const storedConflict = await loadPendingConflict(articleId);
    if (storedConflict) {
      return null;
    }

    const res = await client.api.articles.item.$get(
      { query: { id: articleId } },
      { init: { signal: AbortSignal.timeout(SAVE_TIMEOUT_MS) } },
    );
    if (!res.ok) {
      return null;
    }

    const doc = (await res.json()).data;
    const remote: RemoteArticle = {
      body: doc.body,
      frontmatterRaw: doc.frontmatterRaw,
      revision: doc.revision,
    };

    const asStored = resumeArticle(remote, local);
    if (!asStored.hasUnsyncedChange) {
      await clearUnsyncedChange(articleId);
      return doc;
    }

    if (asStored.sending) {
      if (hasFrontmatterIssue(doc, asStored.sending.frontmatterRaw, remote.frontmatterRaw)) {
        return null;
      }

      const sendingToSend: SendingSnapshot =
        asStored.autosave === true ? asStored.sending : stripSendingAutosave(asStored.sending);

      const savedDoc = await patchArticle(client, articleId, sendingToSend);
      if (!savedDoc) {
        return null;
      }

      const savedRemote: RemoteArticle = {
        body: savedDoc.body,
        frontmatterRaw: savedDoc.frontmatterRaw,
        revision: savedDoc.revision,
      };
      const remaining: ArticleContent = {
        body: asStored.body,
        frontmatterRaw: asStored.frontmatterRaw,
      };
      if (!differsFromRemote(remaining, savedRemote)) {
        await clearUnsyncedChange(articleId);
        return savedDoc;
      }

      const remainingAutosave = asStored.autosave === true;
      await recordEdit(
        articleId,
        remaining,
        savedRemote,
        savedRemote.revision,
        savedRemote,
        undefined,
        remainingAutosave,
      );
      return await sendContent(
        client,
        articleId,
        savedDoc,
        remaining,
        savedRemote,
        remainingAutosave,
      );
    }

    const { resumed: next, conflict } = mergeOnResume(
      doc.type,
      remote,
      asStored,
      doc.status !== "draft",
    );
    if (conflict) {
      return null;
    }

    if (!next.hasUnsyncedChange) {
      await clearUnsyncedChange(articleId);
      return doc;
    }

    return await sendContent(
      client,
      articleId,
      doc,
      { body: next.body, frontmatterRaw: next.frontmatterRaw },
      remote,
      next.autosave === true,
    );
  } catch {
    return null;
  } finally {
    release();
  }
}
