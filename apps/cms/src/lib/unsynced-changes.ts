import { createStore, del, get, keys, set, type UseStore } from "idb-keyval";

export interface UnsyncedChange {
  articleId: string;
  body: string;
  // Optional because records saved before frontmatter editing existed lack it;
  // those never changed the frontmatter, so the remote one applies.
  frontmatterRaw?: string;
  // Kept although nothing reads it until Phase 3: the 3-way merge needs the
  // revision the edit started from, and adding it later would orphan records.
  baseRevision: string;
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
): Promise<void> {
  if (!differsFromRemote(content, remote)) {
    await del(articleId, unsyncedStore());
    return;
  }

  const change: UnsyncedChange = {
    articleId,
    body: content.body,
    frontmatterRaw: content.frontmatterRaw,
    baseRevision,
    updatedAt: new Date().toISOString(),
  };
  await set(articleId, change, unsyncedStore());
}

export function differsFromRemote(content: ArticleContent, remote: RemoteArticle): boolean {
  return content.body !== remote.body || content.frontmatterRaw !== remote.frontmatterRaw;
}

// The device copy always wins until Phase 3 can merge: preferring the remote
// here would silently drop edits that never reached GitHub (ADR-039).
export function resumeArticle(remote: RemoteArticle, local?: UnsyncedChange): ResumedArticle {
  if (!local) {
    return {
      body: remote.body,
      frontmatterRaw: remote.frontmatterRaw,
      baseRevision: remote.revision,
      hasUnsyncedChange: false,
      remoteChangedSinceEdit: false,
    };
  }

  return {
    body: local.body,
    frontmatterRaw: local.frontmatterRaw ?? remote.frontmatterRaw,
    baseRevision: local.baseRevision,
    hasUnsyncedChange: true,
    remoteChangedSinceEdit: local.baseRevision !== remote.revision,
  };
}
