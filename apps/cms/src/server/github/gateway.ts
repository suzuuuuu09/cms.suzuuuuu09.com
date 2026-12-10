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

export interface CommitInfo {
  oid: string;
  parentOids: string[];
  committedDate: string;
  message: string;
}

export interface NewCommit {
  /** `null` creates an orphan commit with no parent and no base tree (ADR-073). */
  parentOid: string | null;
  message: string;
  /** Empty for a commit that keeps the parent's tree; `text: null` deletes the file. */
  files: Array<{ path: string; text: string | null }>;
}

export interface SyncStateRefs {
  mainOid: string;
  draftRefs: Array<{ name: string; oid: string }>;
}

/** One workflow run GitHub reports for a commit (ADR-083). */
export interface WorkflowRunInfo {
  /** `completed`, `in_progress`, `queued`, and so on, as GitHub spells them. */
  status: string;
  /** `success`, `failure`, and so on; `null` while the run has not completed. */
  conclusion: string | null;
  htmlUrl: string;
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
   * One page (from 1) of the commits reachable from `headOid`; empty past the last.
   * Over REST, which orders them by date, not by parentage (ADR-061).
   */
  listCommits(headOid: string, page: number): Promise<CommitInfo[]>;
  createCommit(commit: NewCommit): Promise<string>;
  /** All updates apply or none do; each is conditional on its `beforeOid`. */
  updateRefs(updates: RefUpdate[]): Promise<void>;
  /**
   * The push runs for one commit, newest first. `null` when GitHub will not
   * show them (403/404: the App has no Actions read permission), which the
   * deploy status reports as `unknown` (ADR-083).
   */
  listRunsForCommit(commitSha: string): Promise<WorkflowRunInfo[] | null>;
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
