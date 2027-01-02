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
  parentOid: string | null;
  message: string;
  files: Array<{ path: string; text: string | null }>;
  date?: string;
}

export interface SyncStateRefs {
  mainOid: string;
  draftRefs: Array<{ name: string; oid: string }>;
}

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
  readFiles(requests: Array<{ commitOid: string; path: string }>): Promise<FileAtCommit[]>;
  /** Over REST, which returns files GraphQL would cut short. `null` when the path is absent. */
  readTextFile(commitOid: string, path: string): Promise<string | null>;
  /**
   * One page (from 1) of the commits reachable from `headOid`; empty past the last.
   * Over REST, which orders them by date, not by parentage (ADR-061).
   */
  listCommits(headOid: string, page: number): Promise<CommitInfo[]>;
  createCommit(commit: NewCommit): Promise<string>;
  /** All updates apply or none do; each is conditional on its `beforeOid`. */
  updateRefs(updates: RefUpdate[], beforeSend?: () => Promise<void>): Promise<void>;
  /** Whether `commitOid` is `headOid` or one of its ancestors. */
  containsCommit(headOid: string, commitOid: string): Promise<boolean>;
  listRunsForCommit(commitSha: string): Promise<WorkflowRunInfo[] | null>;
}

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
