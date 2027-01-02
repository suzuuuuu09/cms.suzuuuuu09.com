import { createStore, del, get, keys, set, type UseStore } from "idb-keyval";

export const SAVE_TIMEOUT_MS = 30_000;

export interface SendingSnapshot {
  body: string;
  frontmatterRaw: string;
  revision: string;
  autosave?: true;
}

export interface UnsyncedChange {
  articleId: string;
  body: string;
  frontmatterRaw?: string;
  baseRevision: string;
  // Optional because Phase 2 records lacked the base text; those fall back to
  // manual conflict resolution when the remote moved on (ADR-060).
  baseBody?: string;
  baseFrontmatterRaw?: string;
  updatedAt: string;
  sending?: SendingSnapshot;
  autosave?: true;
}

export interface ArticleContent {
  body: string;
  frontmatterRaw: string;
}

export interface RemoteArticle extends ArticleContent {
  revision: string;
}

export interface ResumedArticle extends ArticleContent {
  baseRevision: string;
  baseBody?: string;
  baseFrontmatterRaw?: string;
  hasUnsyncedChange: boolean;
  remoteChangedSinceEdit: boolean;
  sending?: SendingSnapshot;
  autosave?: true;
}

let store: UseStore | undefined;
function unsyncedStore(): UseStore {
  store ??= createStore("cms", "unsynced-changes");
  return store;
}

export function loadUnsyncedChange(articleId: string): Promise<UnsyncedChange | undefined> {
  return get<UnsyncedChange>(articleId, unsyncedStore());
}

export function clearUnsyncedChange(articleId: string): Promise<void> {
  return del(articleId, unsyncedStore());
}

export async function listUnsyncedArticleIds(): Promise<string[]> {
  const ids = await keys<string>(unsyncedStore());
  return ids.map(String);
}

export async function recordEdit(
  articleId: string,
  content: ArticleContent,
  remote: RemoteArticle,
  baseRevision: string,
  baseContent?: ArticleContent,
  sending?: SendingSnapshot,
  autosave?: boolean,
): Promise<void> {
  if (!differsFromRemote(content, remote) && !sending) {
    await del(articleId, unsyncedStore());
    return;
  }

  const base =
    baseContent ??
    (baseRevision === remote.revision
      ? { body: remote.body, frontmatterRaw: remote.frontmatterRaw }
      : undefined);

  const change: UnsyncedChange = {
    articleId,
    body: content.body,
    frontmatterRaw: content.frontmatterRaw,
    baseRevision,
    ...(base ? { baseBody: base.body, baseFrontmatterRaw: base.frontmatterRaw } : {}),
    updatedAt: new Date().toISOString(),
    ...(sending ? { sending } : {}),
    ...(autosave ? { autosave: true as const } : {}),
  };
  await set(articleId, change, unsyncedStore());
}

export function differsFromRemote(content: ArticleContent, remote: ArticleContent): boolean {
  return content.body !== remote.body || content.frontmatterRaw !== remote.frontmatterRaw;
}

export function stripSendingAutosave(snapshot: SendingSnapshot): SendingSnapshot {
  if (!snapshot.autosave) {
    return snapshot;
  }
  return {
    body: snapshot.body,
    frontmatterRaw: snapshot.frontmatterRaw,
    revision: snapshot.revision,
  };
}

export function resumeArticle(remote: RemoteArticle, local?: UnsyncedChange): ResumedArticle {
  if (!local) {
    return {
      body: remote.body,
      frontmatterRaw: remote.frontmatterRaw,
      baseRevision: remote.revision,
      baseBody: remote.body,
      baseFrontmatterRaw: remote.frontmatterRaw,
      hasUnsyncedChange: false,
      remoteChangedSinceEdit: false,
    };
  }

  const frontmatterRaw = local.frontmatterRaw ?? remote.frontmatterRaw;
  if (!differsFromRemote({ body: local.body, frontmatterRaw }, remote)) {
    return {
      body: remote.body,
      frontmatterRaw: remote.frontmatterRaw,
      baseRevision: remote.revision,
      baseBody: remote.body,
      baseFrontmatterRaw: remote.frontmatterRaw,
      hasUnsyncedChange: false,
      remoteChangedSinceEdit: false,
    };
  }

  if (local.sending && !differsFromRemote(local.sending, remote)) {
    return {
      body: local.body,
      frontmatterRaw,
      baseRevision: remote.revision,
      baseBody: remote.body,
      baseFrontmatterRaw: remote.frontmatterRaw,
      hasUnsyncedChange: true,
      remoteChangedSinceEdit: false,
      ...(local.autosave === true ? { autosave: true as const } : {}),
    };
  }

  const sendingToRetry =
    local.sending && remote.revision === local.sending.revision ? local.sending : undefined;
  const unknownSending = local.sending !== undefined && !sendingToRetry;
  const autosave = local.autosave === true && (!unknownSending || local.sending?.autosave === true);

  return {
    body: local.body,
    frontmatterRaw,
    baseRevision: local.baseRevision,
    ...(local.baseBody !== undefined ? { baseBody: local.baseBody } : {}),
    ...(local.baseFrontmatterRaw !== undefined
      ? { baseFrontmatterRaw: local.baseFrontmatterRaw }
      : {}),
    hasUnsyncedChange: true,
    remoteChangedSinceEdit: local.baseRevision !== remote.revision,
    ...(sendingToRetry ? { sending: sendingToRetry } : {}),
    ...(autosave ? { autosave: true as const } : {}),
  };
}
