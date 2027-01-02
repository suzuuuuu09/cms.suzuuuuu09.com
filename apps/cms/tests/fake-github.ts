// In-memory stand-in for GitHubGateway. It reproduces only what the PoCs showed
// GitHub doing: content-addressed blobs, conditional all-or-nothing updateRefs,
// and a refusal that does not say why (ADR-055).
import { createHash } from "node:crypto";
import { validateArticleId } from "@cms/api-contract/schemas";
import {
  type CommitInfo,
  type FileAtCommit,
  GitHubError,
  type GitHubGateway,
  type NewCommit,
  type RefUpdate,
  type WorkflowRunInfo,
} from "@/server/github/gateway";
import { ZERO_OID } from "@/server/github/ref-names";

interface FakeCommit {
  oid: string;
  parentOid: string | null;
  message: string;
  files: Map<string, string>;
  committedDate: string;
}

export type UpdateRefsFault =
  | "lose-response" // applies, then the answer never arrives
  | "refuse"
  | ((fake: FakeGitHub) => void);

export class FakeGitHub implements GitHubGateway {
  readonly refs = new Map<string, string>();
  readonly commits = new Map<string, FakeCommit>();
  readonly faults: UpdateRefsFault[] = [];
  createdCommits = 0;
  workflowRuns: WorkflowRunInfo[] = [];
  /** When set, runs read as unreadable, like a 403 without the Actions permission. */
  workflowRunsHidden = false;
  readonly runListCalls: string[] = [];
  commitPageReads = 0;
  commitPageSize = 3;
  bodyReads = 0;
  private nextOid = 1;
  private readonly blobOids = new Map<string, string>();
  private readonly commitOids = new Map<string, string>();

  constructor(mainFiles: Record<string, string>) {
    const root = this.store("Initial commit", new Map(Object.entries(mainFiles)), null);
    this.refs.set("refs/heads/main", root);
  }

  private oid(): string {
    return (this.nextOid++).toString(16).padStart(40, "0");
  }

  private blobOid(text: string): string {
    let oid = this.blobOids.get(text);
    if (!oid) {
      const bytes = Buffer.from(text, "utf8");
      oid = createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
      this.blobOids.set(text, oid);
    }
    return oid;
  }

  // Content-addressed like Git within one second: same parent, tree and message give the same
  // OID. Without this, a test could not notice a missing lifecycle commit (ADR-055).
  private store(
    message: string,
    files: Map<string, string>,
    parentOid: string | null,
    date?: string,
  ): string {
    const key = JSON.stringify([parentOid, message, [...files].sort(), date ?? null]);
    let oid = this.commitOids.get(key);
    if (!oid) {
      oid = this.oid();
      this.commitOids.set(key, oid);
      this.commits.set(oid, {
        oid,
        parentOid,
        message,
        files,
        committedDate: date ?? new Date().toISOString(),
      });
    }
    return oid;
  }

  private commit(oid: string): FakeCommit {
    const commit = this.commits.get(oid);
    if (!commit) {
      throw new Error(`No commit ${oid}`);
    }
    return commit;
  }

  fileAt(refName: string, path: string): string | undefined {
    const oid = this.refs.get(refName);
    return oid ? this.commit(oid).files.get(path) : undefined;
  }

  messageAt(oid: string): string {
    return this.commit(oid).message;
  }

  parentOf(oid: string): string | null {
    return this.commit(oid).parentOid;
  }

  async readRef(name: string) {
    return this.refs.get(name) ?? null;
  }

  async listRefs(prefix: string) {
    return [...this.refs]
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, oid]) => ({ name, oid }));
  }

  async readSyncState() {
    const mainOid = this.refs.get("refs/heads/main");
    if (!mainOid) {
      throw new GitHubError("misconfigured", "The content repository has no main branch.");
    }
    return {
      mainOid,
      draftRefs: await this.listRefs("refs/heads/draft/"),
    };
  }

  async readMainArticles() {
    this.bodyReads += 1;
    const main = this.commit(this.refs.get("refs/heads/main") ?? "");
    return {
      commitOid: main.oid,
      committedDate: main.committedDate,
      files: [...main.files]
        .filter(([path]) => validateArticleId(path).ok)
        .map(([path, text]) => ({ path, blobOid: this.blobOid(text), text })),
    };
  }

  async readFiles(requests: Array<{ commitOid: string; path: string }>): Promise<FileAtCommit[]> {
    this.bodyReads += 1;
    return requests.map(({ commitOid, path }) => {
      const commit = this.commit(commitOid);
      const text = commit.files.get(path);
      return {
        commitOid,
        committedDate: commit.committedDate,
        message: commit.message,
        file: text === undefined ? null : { path, blobOid: this.blobOid(text), text },
      };
    });
  }

  async readTextFile(commitOid: string, path: string): Promise<string | null> {
    return this.commit(commitOid).files.get(path) ?? null;
  }

  // Oldest first: the opposite of what the store needs, so it cannot rely on
  // REST's date order matching parentage (ADR-061).
  async listCommits(headOid: string, page: number): Promise<CommitInfo[]> {
    this.commitPageReads += 1;
    const ancestors: FakeCommit[] = [];
    for (let oid: string | null = headOid; oid !== null; oid = this.commit(oid).parentOid) {
      ancestors.push(this.commit(oid));
    }

    const start = (page - 1) * this.commitPageSize;
    return ancestors
      .reverse()
      .slice(start, start + this.commitPageSize)
      .map((commit) => ({
        oid: commit.oid,
        parentOids: commit.parentOid === null ? [] : [commit.parentOid],
        committedDate: commit.committedDate,
        message: commit.message,
      }));
  }

  async createCommit({ parentOid, message, files, date }: NewCommit) {
    const next = new Map(parentOid === null ? [] : this.commit(parentOid).files);
    for (const file of files) {
      if (file.text === null) {
        next.delete(file.path);
      } else {
        next.set(file.path, file.text);
      }
    }
    this.createdCommits += 1;
    return this.store(message, next, parentOid, date);
  }

  async listRunsForCommit(commitSha: string): Promise<WorkflowRunInfo[] | null> {
    this.runListCalls.push(commitSha);
    return this.workflowRunsHidden ? null : [...this.workflowRuns];
  }

  async updateRefs(updates: RefUpdate[], beforeSend?: () => Promise<void>) {
    if (beforeSend) {
      await beforeSend();
    }
    const fault = this.faults.shift();
    if (fault === "refuse") {
      throw new GitHubError("rejected", "refused");
    }
    if (typeof fault === "function") {
      fault(this);
    }

    const conditionsHold = updates.every(
      (update) => (this.refs.get(update.name) ?? ZERO_OID) === update.beforeOid,
    );
    if (!conditionsHold) {
      throw new GitHubError("rejected", "refused");
    }

    for (const update of updates) {
      if (update.beforeOid !== ZERO_OID && update.afterOid !== ZERO_OID) {
        if (!(await this.containsCommit(update.afterOid, update.beforeOid))) {
          throw new GitHubError("rejected", "refused");
        }
      }
    }

    for (const update of updates) {
      if (update.afterOid === ZERO_OID) {
        this.refs.delete(update.name);
      } else {
        this.refs.set(update.name, update.afterOid);
      }
    }

    if (fault === "lose-response") {
      throw new GitHubError("unavailable", "connection reset");
    }
  }

  async containsCommit(headOid: string, commitOid: string): Promise<boolean> {
    for (let oid: string | null = headOid; oid !== null; oid = this.parentOf(oid)) {
      if (oid === commitOid) {
        return true;
      }
    }
    return false;
  }
}
