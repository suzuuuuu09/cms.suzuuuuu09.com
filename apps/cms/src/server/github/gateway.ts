// The GitHub operations the article store needs (ADR-059). Tests replace this
// port with an in-memory fake; the HTTP adapter is checked against a real test
// repository by hand.

export interface RefUpdate {
  /** Fully qualified, such as `refs/heads/draft/blog/a.md`. */
  name: string;
  beforeOid: string;
  afterOid: string;
}

export interface ArticleFile {
  path: string;
  blobOid: string;
  text: string;
}

export interface MainArticles {
  commitOid: string;
  committedDate: string;
  /** `blog/*.md`, `product/*.md` and the managed fixed pages. */
  files: ArticleFile[];
}

export interface FileAtCommit {
  commitOid: string;
  committedDate: string;
  message: string;
  file: ArticleFile | null;
}

export interface NewCommit {
  parentOid: string;
  message: string;
  /** Empty for a commit that keeps the parent's tree. */
  files: Array<{ path: string; text: string }>;
}

export interface CommitSummary {
  oid: string;
  message: string;
  committedDate: string;
}

export interface SyncStateRefs {
  mainOid: string;
  draftRefs: Array<{ name: string; oid: string }>;
}

export interface GitHubGateway {
  /** Reads over REST, which also sees `refs/history/` (ADR-057). `null` when the ref is absent. */
  readRef(name: string): Promise<string | null>;
  listRefs(prefix: string): Promise<Array<{ name: string; oid: string }>>;
  readSyncState(): Promise<SyncStateRefs>;
  readMainArticles(): Promise<MainArticles>;
  /** One result per request, in the same order. */
  readFiles(requests: Array<{ commitOid: string; path: string }>): Promise<FileAtCommit[]>;
  /**
   * Commits from `headOid` back to and including the first one that carries a
   * `CMS-Lifecycle` trailer, newest first. `null` when none turns up within a
   * bounded walk: a draft made outside the CMS reaches into main's history.
   */
  listLifecycleCommits(headOid: string): Promise<CommitSummary[] | null>;
  createCommit(commit: NewCommit): Promise<string>;
  /** All updates apply or none do; each is conditional on its `beforeOid`. */
  updateRefs(updates: RefUpdate[]): Promise<void>;
}

/**
 * - `unavailable`: may succeed later (5xx, timeout, rate limit, lost response).
 * - `misconfigured`: cannot succeed until the deployment changes (key, permission, repository).
 * - `rejected`: GitHub refused `updateRefs`; the reason is not told apart (ADR-055).
 */
export type GitHubErrorKind = "unavailable" | "misconfigured" | "rejected";

export class GitHubError extends Error {
  readonly kind: GitHubErrorKind;
  readonly retryAfterSeconds?: number;

  constructor(kind: GitHubErrorKind, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "GitHubError";
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
