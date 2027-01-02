import type { CmsActorType } from "@cms/api-contract/schemas";
import { revisionConflict } from "../articles";
import { DRAFT_REVISION_PREFIX, MAIN_REF } from "../draft-store";
import { applyRefUpdates } from "../github/draft-store";
import { GitHubError, type GitHubGateway } from "../github/gateway";
import { type DraftsDatabase, draftsUnavailableError, queryD1 } from "./database";

export const WRITABLE_CONDITION =
  "(SELECT mode FROM store_state WHERE id = 1) = 'd1' AND NOT EXISTS (SELECT 1 FROM jobs WHERE article_id = ?)";

const D1_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const D1_SEND_DEADLINE = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-60 seconds')";
const D1_CANCEL_DEADLINE = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-120 seconds')";

export interface MainChange {
  id: string;
  kind: "publish" | "delete";
  commitOid: string;
  parentOid: string;
  draftRevision: string | null;
  removed: { text: string; lifecycleId: string } | null;
  actor: CmsActorType;
}

export interface MainJobs {
  run(change: MainChange, assertStillProtected?: () => void): Promise<void>;
  settle(articleId?: string): Promise<void>;
}

interface PendingJob {
  articleId: string;
  commitOid: string;
  parentOid: string;
  expired: boolean;
}

type JobOutcome = "landed" | "canceled" | "unknown";

export async function isWritableInD1(db: DraftsDatabase, id: string): Promise<boolean> {
  const row = await queryD1(() =>
    db.prepare(`SELECT 1 AS ok WHERE ${WRITABLE_CONDITION}`).bind(id).first<{ ok: number }>(),
  );
  return row !== null;
}

export async function assertWritableInD1(db: DraftsDatabase, id: string): Promise<void> {
  if (!(await isWritableInD1(db, id))) {
    throw draftsUnavailableError("Draft cannot be written right now.");
  }
}

export async function throwWriteFailure(db: DraftsDatabase, id: string): Promise<never> {
  if (!(await isWritableInD1(db, id))) {
    throw draftsUnavailableError("Draft cannot be written right now.");
  }
  throw revisionConflict(id);
}

export function createMainJobs(
  gateway: GitHubGateway,
  db: DraftsDatabase,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): MainJobs {
  const { sleep } = options;

  async function complete(articleId: string, commitOid: string): Promise<void> {
    try {
      await db.batch([
        db
          .prepare(
            `INSERT OR IGNORE INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at)
SELECT substr(drafts.revision, ${DRAFT_REVISION_PREFIX.length + 1}), drafts.article_id, drafts.lifecycle_id, drafts.text, drafts.updated_by, NULL, drafts.updated_at
FROM jobs
JOIN drafts ON drafts.article_id = jobs.article_id AND drafts.revision = jobs.draft_revision
WHERE jobs.article_id = ? AND jobs.commit_oid = ?`,
          )
          .bind(articleId, commitOid),
        db
          .prepare(
            `INSERT OR IGNORE INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at)
SELECT commit_oid, article_id, lifecycle_id, text, actor, NULL, created_at
FROM jobs
WHERE article_id = ? AND commit_oid = ? AND text IS NOT NULL`,
          )
          .bind(articleId, commitOid),
        db
          .prepare(
            `DELETE FROM drafts
WHERE article_id = ?
  AND revision = (SELECT draft_revision FROM jobs WHERE article_id = ? AND commit_oid = ?)`,
          )
          .bind(articleId, articleId, commitOid),
        db
          .prepare("DELETE FROM jobs WHERE article_id = ? AND commit_oid = ?")
          .bind(articleId, commitOid),
      ]);
    } catch (error) {
      console.error("Failed to complete draft job.", error);
    }
  }

  async function drop(articleId: string, commitOid: string): Promise<void> {
    try {
      await db
        .prepare("DELETE FROM jobs WHERE article_id = ? AND commit_oid = ?")
        .bind(articleId, commitOid)
        .run();
    } catch (error) {
      console.error("Failed to drop draft job.", error);
    }
  }

  async function decideOutcome(job: PendingJob): Promise<JobOutcome> {
    let headOid: string | null;
    try {
      headOid = await gateway.readRef(MAIN_REF);
    } catch {
      return "unknown";
    }
    if (!headOid) {
      return "unknown";
    }
    if (headOid === job.commitOid) {
      return "landed";
    }
    if (headOid === job.parentOid) {
      return job.expired ? "canceled" : "unknown";
    }
    try {
      return (await gateway.containsCommit(headOid, job.commitOid)) ? "landed" : "canceled";
    } catch {
      return "unknown";
    }
  }

  async function settleJob(job: PendingJob): Promise<JobOutcome> {
    const outcome = await decideOutcome(job);
    if (outcome === "landed") {
      await complete(job.articleId, job.commitOid);
    } else if (outcome === "canceled") {
      await drop(job.articleId, job.commitOid);
    }
    return outcome;
  }

  return {
    async run(change: MainChange, assertStillProtected?: () => void): Promise<void> {
      let result;
      try {
        result = await db
          .prepare(
            `INSERT INTO jobs (article_id, kind, commit_oid, parent_oid, draft_revision, text, lifecycle_id, actor, created_at)
SELECT ?, ?, ?, ?, ?, ?, ?, ?, ${D1_NOW}
WHERE ${WRITABLE_CONDITION}
  AND (SELECT revision FROM drafts WHERE article_id = ?) IS ?`,
          )
          .bind(
            change.id,
            change.kind,
            change.commitOid,
            change.parentOid,
            change.draftRevision,
            change.removed?.text ?? null,
            change.removed?.lifecycleId ?? null,
            change.actor,
            change.id,
            change.id,
            change.draftRevision,
          )
          .run();
      } catch (error) {
        await drop(change.id, change.commitOid);
        throw draftsUnavailableError("Draft job could not be recorded.", error);
      }

      if (result.meta.changes !== 1) {
        await throwWriteFailure(db, change.id);
      }

      let sent = false;
      const beforeSend = async () => {
        assertStillProtected?.();
        const row = await queryD1(() =>
          db
            .prepare(
              `SELECT 1 AS ok
FROM jobs
WHERE article_id = ?
  AND commit_oid = ?
  AND created_at > ${D1_SEND_DEADLINE}
  AND (SELECT mode FROM store_state WHERE id = 1) = 'd1'`,
            )
            .bind(change.id, change.commitOid)
            .first<{ ok: number }>(),
        );
        if (!row) {
          throw draftsUnavailableError("Draft job can no longer be sent.");
        }
        sent = true;
      };

      try {
        await applyRefUpdates(
          gateway,
          change.id,
          [{ name: MAIN_REF, beforeOid: change.parentOid, afterOid: change.commitOid }],
          { sleep, beforeSend },
        );
      } catch (error) {
        if (!sent) {
          await drop(change.id, change.commitOid);
          throw error;
        }
        const outcome = await settleJob({
          articleId: change.id,
          commitOid: change.commitOid,
          parentOid: change.parentOid,
          expired: false,
        });
        if (outcome === "landed") {
          return;
        }
        if (outcome === "canceled") {
          throw error;
        }
        if (error instanceof GitHubError) {
          throw error;
        }
        throw draftsUnavailableError("The result of updating main is not known yet.", error);
      }

      await complete(change.id, change.commitOid);
    },

    async settle(articleId?: string): Promise<void> {
      const { results: rows } = await queryD1(() =>
        db
          .prepare(
            `SELECT article_id, commit_oid, parent_oid, created_at <= ${D1_CANCEL_DEADLINE} AS expired FROM jobs`,
          )
          .all<{
            article_id: string;
            commit_oid: string;
            parent_oid: string;
            expired: number;
          }>(),
      );

      for (const row of rows) {
        await settleJob({
          articleId: row.article_id,
          commitOid: row.commit_oid,
          parentOid: row.parent_oid,
          expired: row.expired === 1,
        });
      }

      if (articleId !== undefined) {
        const remaining = await queryD1(() =>
          db
            .prepare("SELECT 1 AS ok FROM jobs WHERE article_id = ?")
            .bind(articleId)
            .first<{ ok: number }>(),
        );
        if (remaining !== null) {
          throw draftsUnavailableError("Draft has an unfinished publish or delete.");
        }
      }
    },
  };
}
