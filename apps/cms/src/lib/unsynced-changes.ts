import { createStore, del, get, keys, set, type UseStore } from "idb-keyval";

export interface UnsyncedChange {
  articleId: string;
  body: string;
  // Optional because records saved before frontmatter editing existed lack it;
  // those never changed the frontmatter, so the remote one applies.
  frontmatterRaw?: string;
  baseRevision: string;
  // Optional because Phase 2 records lacked the base text; those fall back to
  // manual conflict resolution when the remote moved on (ADR-060).
  baseBody?: string;
  baseFrontmatterRaw?: string;
  updatedAt: string;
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
}

// Opened lazily because pages are also rendered where IndexedDB does not exist.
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

// A record identical to the remote is not an unsynced change, so it is removed
// instead of being kept as a stale copy.
export async function recordEdit(
  articleId: string,
  content: ArticleContent,
  remote: RemoteArticle,
  baseRevision: string,
  baseContent?: ArticleContent,
): Promise<void> {
  if (!differsFromRemote(content, remote)) {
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
  };
  await set(articleId, change, unsyncedStore());
}

export function differsFromRemote(content: ArticleContent, remote: ArticleContent): boolean {
  return content.body !== remote.body || content.frontmatterRaw !== remote.frontmatterRaw;
}

// The device copy wins whenever it differs from the remote, so edits that
// never reached GitHub are never dropped (ADR-039, ADR-060). When both halves
// match the remote, an earlier save whose response was lost counts as synced.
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
  };
}
