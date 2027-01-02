import {
  type ArticleSyncState,
  type CmsActorType,
  CmsApiHttpError,
  type LifecycleSummary,
  type VersionSummary,
} from "@cms/api-contract/schemas";
import { versionNotFound } from "../articles";
import {
  type DraftDeleteInput,
  type DraftEdit,
  type DraftPublishInput,
  type DraftRecord,
  draftRevision,
  DRAFT_REVISION_PREFIX,
  type DraftStore,
  MAIN_REF,
  type MainRead,
  type VersionRecord,
} from "../draft-store";
import { applyRefUpdates, contentCommitMessage } from "../github/draft-store";
import { GitHubError, type GitHubGateway } from "../github/gateway";
import { createLifecycleId, isLifecycleId, lifecycleStartedAt } from "../github/ref-names";
import { type DraftsDatabase, draftsUnavailableError, queryD1 } from "./database";
import { assertWritableInD1, createMainJobs, throwWriteFailure, WRITABLE_CONDITION } from "./jobs";

const MAX_ARTICLE_BYTES = 500_000;
const VERSION_INTERVAL_MS = 5 * 60 * 1000;
const LARGE_DELETION_CHARS = 200;
const UNDO_RETRY_DELAYS_MS = [1000, 2000];
const textEncoder = new TextEncoder();

interface DraftRow {
  article_id: string;
  revision: string;
  text: string;
  lifecycle_id: string;
  updated_at: string;
  updated_by: string;
}

interface VersionRow {
  id: string;
  actor: string;
  restored_from: string | null;
  created_at: string;
}

interface VersionWithTextRow extends VersionRow {
  text: string;
}

interface RemovedRow {
  article_id: string;
  id: string;
  text: string;
  actor: string;
  created_at: string;
  lifecycle_id: string;
}

export interface D1DraftStoreOptions {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

function randomVersionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function actorValue(raw: string): CmsActorType {
  return raw === "cli" ? "cli" : "web";
}

function versionIdFromRevision(revision: string): string {
  return revision.startsWith(DRAFT_REVISION_PREFIX)
    ? revision.slice(DRAFT_REVISION_PREFIX.length)
    : randomVersionId();
}

function crossesVersionBucket(previousIso: string, currentIso: string): boolean {
  const previous = Date.parse(previousIso);
  const current = Date.parse(currentIso);
  if (Number.isNaN(previous) || Number.isNaN(current)) {
    return true;
  }
  return Math.floor(previous / VERSION_INTERVAL_MS) !== Math.floor(current / VERSION_INTERVAL_MS);
}

function codePointCount(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

function draftRecordFromRow(row: DraftRow): DraftRecord {
  return {
    id: row.article_id,
    text: row.text,
    revision: row.revision,
    lifecycleId: row.lifecycle_id,
    updatedAt: row.updated_at,
    updatedBy: actorValue(row.updated_by),
  };
}

function assertArticleSize(text: string): void {
  if (textEncoder.encode(text).byteLength > MAX_ARTICLE_BYTES) {
    throw new CmsApiHttpError(
      422,
      "PAYLOAD_TOO_LARGE",
      "Article size exceeds the 500 KB (500,000 byte) limit.",
      {
        hint: "Shorten or split the article so frontmatter and body fit within 500,000 UTF-8 bytes.",
      },
    );
  }
}

async function readDraftRevision(db: DraftsDatabase, id: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT revision FROM drafts WHERE article_id = ?")
    .bind(id)
    .first<{ revision: string }>();
  return row?.revision ?? null;
}

export function createD1DraftStore(
  gateway: GitHubGateway,
  db: DraftsDatabase,
  options: D1DraftStoreOptions = {},
): DraftStore {
  const {
    now = () => new Date(),
    sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options;
  const jobs = createMainJobs(gateway, db, { sleep });

  return {
    assertArticleSize,

    async readAll(): Promise<DraftRecord[]> {
      const result = await queryD1(() =>
        db
          .prepare(
            "SELECT article_id, revision, text, lifecycle_id, updated_at, updated_by FROM drafts",
          )
          .all<DraftRow>(),
      );
      return result.results.map(draftRecordFromRow);
    },

    async readWithMain(id: string): Promise<{ draft: DraftRecord | null; main: MainRead }> {
      const draftRow = queryD1(() =>
        db
          .prepare(
            "SELECT article_id, revision, text, lifecycle_id, updated_at, updated_by FROM drafts WHERE article_id = ?",
          )
          .bind(id)
          .first<DraftRow>(),
      );
      const [row, mainOid] = await Promise.all([draftRow, gateway.readRef(MAIN_REF)]);
      if (!mainOid) {
        throw new GitHubError("misconfigured", "The content repository has no main branch.");
      }

      const [read] = await gateway.readFiles([{ commitOid: mainOid, path: id }]);
      return { draft: row ? draftRecordFromRow(row) : null, main: { mainOid, read } };
    },

    async readSyncState(): Promise<ArticleSyncState> {
      const [mainOid, rows] = await Promise.all([
        gateway.readRef(MAIN_REF),
        queryD1(() =>
          db
            .prepare("SELECT article_id, revision FROM drafts")
            .all<{ article_id: string; revision: string }>(),
        ),
      ]);
      if (!mainOid) {
        throw new GitHubError("misconfigured", "The content repository has no main branch.");
      }

      const drafts: Record<string, string> = {};
      for (const row of rows.results) {
        drafts[row.article_id] = row.revision;
      }
      return { mainVersion: mainOid, drafts };
    },

    async open(
      id: string,
      base: { mainOid: string; text: string | undefined },
      edit: DraftEdit,
    ): Promise<string> {
      assertArticleSize(edit.text);

      const versionId = randomVersionId();
      const revision = draftRevision(versionId);
      const lifecycleId = createLifecycleId(now());
      const createdAt = now().toISOString();

      const statements = [
        db
          .prepare(
            `INSERT INTO drafts (article_id, revision, text, lifecycle_id, updated_at, updated_by)
SELECT ?, ?, ?, ?, ?, ?
WHERE NOT EXISTS (SELECT 1 FROM drafts WHERE article_id = ?)
  AND ${WRITABLE_CONDITION}`,
          )
          .bind(id, revision, edit.text, lifecycleId, createdAt, edit.actor, id, id),
      ];

      if (base.text !== undefined) {
        statements.push(
          db
            .prepare(
              `INSERT INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at)
SELECT ?, ?, ?, ?, 'web', NULL, ?
FROM drafts
WHERE article_id = ? AND revision = ?`,
            )
            .bind(randomVersionId(), id, lifecycleId, base.text, createdAt, id, revision),
        );
      }

      statements.push(
        db
          .prepare(
            `INSERT INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at)
SELECT ?, ?, ?, ?, ?, ?, ?
FROM drafts
WHERE article_id = ? AND revision = ?`,
          )
          .bind(
            versionId,
            id,
            lifecycleId,
            edit.text,
            edit.actor,
            edit.restoredFrom ?? null,
            createdAt,
            id,
            revision,
          ),
      );

      let results;
      try {
        results = await db.batch(statements);
      } catch (error) {
        try {
          if ((await readDraftRevision(db, id)) === revision) {
            return revision;
          }
        } catch {}
        throw draftsUnavailableError("Draft could not be saved.", error);
      }

      if (results[0]?.meta.changes !== 1) {
        await throwWriteFailure(db, id);
      }
      if (results.some((result) => result.meta.changes !== 1)) {
        throw draftsUnavailableError("Draft version could not be saved.");
      }

      return revision;
    },

    async undoOpen(id: string, revision: string): Promise<void> {
      const statements = [
        db
          .prepare(
            `DELETE FROM versions
WHERE article_id = ?
  AND lifecycle_id = (SELECT lifecycle_id FROM drafts WHERE article_id = ? AND revision = ?)
  AND ${WRITABLE_CONDITION}`,
          )
          .bind(id, id, revision, id),
        db
          .prepare(
            `DELETE FROM drafts
WHERE article_id = ? AND revision = ?
  AND ${WRITABLE_CONDITION}`,
          )
          .bind(id, revision, id),
      ];

      for (let attempt = 0; ; attempt += 1) {
        try {
          await db.batch(statements);
          break;
        } catch (error) {
          const delay = UNDO_RETRY_DELAYS_MS[attempt];
          if (delay === undefined) {
            throw draftsUnavailableError("An outdated draft could not be removed.", error);
          }
          await sleep(delay);
        }
      }

      if ((await queryD1(() => readDraftRevision(db, id))) === revision) {
        throw draftsUnavailableError("An outdated draft could not be removed.");
      }
    },

    async save(draft: DraftRecord, edit: DraftEdit): Promise<string> {
      assertArticleSize(edit.text);

      const versionId = randomVersionId();
      const revision = draftRevision(versionId);
      const updatedAt = now().toISOString();
      const isAutosave = edit.autosave === true;
      const keepPrevious =
        !isAutosave ||
        crossesVersionBucket(draft.updatedAt, updatedAt) ||
        codePointCount(draft.text) - codePointCount(edit.text) >= LARGE_DELETION_CHARS;

      const statements = [];
      if (keepPrevious) {
        statements.push(
          db
            .prepare(
              `INSERT OR IGNORE INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at)
SELECT ?, article_id, lifecycle_id, text, updated_by, NULL, updated_at
FROM drafts
WHERE article_id = ? AND revision = ?
  AND ${WRITABLE_CONDITION}`,
            )
            .bind(versionIdFromRevision(draft.revision), draft.id, draft.revision, draft.id),
        );
      }

      const updateIndex = statements.length;
      statements.push(
        db
          .prepare(
            `UPDATE drafts
SET revision = ?, text = ?, updated_at = ?, updated_by = ?
WHERE article_id = ? AND revision = ?
  AND ${WRITABLE_CONDITION}`,
          )
          .bind(revision, edit.text, updatedAt, edit.actor, draft.id, draft.revision, draft.id),
      );

      let currentVersionIndex: number | null = null;
      if (!isAutosave) {
        currentVersionIndex = statements.length;
        statements.push(
          db
            .prepare(
              `INSERT INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at)
SELECT ?, article_id, lifecycle_id, ?, ?, ?, ?
FROM drafts
WHERE article_id = ? AND revision = ?`,
            )
            .bind(
              versionId,
              edit.text,
              edit.actor,
              edit.restoredFrom ?? null,
              updatedAt,
              draft.id,
              revision,
            ),
        );
      }

      let results;
      try {
        results = await db.batch(statements);
      } catch (error) {
        try {
          if ((await readDraftRevision(db, draft.id)) === revision) {
            return revision;
          }
        } catch {}
        throw draftsUnavailableError("Draft could not be saved.", error);
      }

      if (results[updateIndex]?.meta.changes !== 1) {
        await throwWriteFailure(db, draft.id);
      }
      if (currentVersionIndex !== null && results[currentVersionIndex]?.meta.changes !== 1) {
        throw draftsUnavailableError("Draft version could not be saved.");
      }

      return revision;
    },

    async discard(draft: DraftRecord): Promise<string> {
      if (draft.lifecycleId === null) {
        throw draftsUnavailableError("Draft lifecycle is missing.");
      }
      const lifecycleId = draft.lifecycleId;

      let results;
      try {
        results = await db.batch([
          db
            .prepare(
              `INSERT OR IGNORE INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at)
SELECT ?, article_id, lifecycle_id, text, updated_by, NULL, updated_at
FROM drafts
WHERE article_id = ? AND revision = ?
  AND ${WRITABLE_CONDITION}`,
            )
            .bind(versionIdFromRevision(draft.revision), draft.id, draft.revision, draft.id),
          db
            .prepare(
              `DELETE FROM drafts
WHERE article_id = ? AND revision = ?
  AND ${WRITABLE_CONDITION}`,
            )
            .bind(draft.id, draft.revision, draft.id),
        ]);
      } catch (error) {
        try {
          if ((await readDraftRevision(db, draft.id)) === null) {
            return lifecycleId;
          }
        } catch {}
        throw draftsUnavailableError("Draft could not be discarded.", error);
      }

      if (results[1]?.meta.changes !== 1) {
        await throwWriteFailure(db, draft.id);
      }

      return lifecycleId;
    },

    async readRemoved(existingIds: ReadonlySet<string>): Promise<DraftRecord[]> {
      const result = await queryD1(() =>
        db
          .prepare(
            `SELECT article_id, id, text, actor, created_at, lifecycle_id
FROM versions
WHERE seq IN (SELECT MAX(seq) FROM versions GROUP BY article_id)
  AND article_id NOT IN (SELECT article_id FROM drafts)
  AND article_id NOT IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify([...existingIds]))
          .all<RemovedRow>(),
      );

      return result.results.map((row) => ({
        id: row.article_id,
        text: row.text,
        revision: `v1:h:${row.id}`,
        lifecycleId: row.lifecycle_id,
        updatedAt: row.created_at,
        updatedBy: actorValue(row.actor),
      }));
    },

    async listHistory(id: string): Promise<LifecycleSummary[]> {
      const [draft, versionLifecycles] = await queryD1(() =>
        Promise.all([
          db
            .prepare("SELECT lifecycle_id FROM drafts WHERE article_id = ?")
            .bind(id)
            .first<{ lifecycle_id: string }>(),
          db
            .prepare("SELECT DISTINCT lifecycle_id FROM versions WHERE article_id = ?")
            .bind(id)
            .all<{ lifecycle_id: string }>(),
        ]),
      );

      const editingLifecycleId = draft?.lifecycle_id ?? null;
      const discarded = versionLifecycles.results
        .map((row) => row.lifecycle_id)
        .filter((lifecycleId) => lifecycleId !== editingLifecycleId)
        .sort()
        .reverse()
        .map((lifecycleId): LifecycleSummary => ({
          lifecycleId,
          state: "discarded",
          startedAt: isLifecycleId(lifecycleId) ? lifecycleStartedAt(lifecycleId) : null,
        }));

      if (editingLifecycleId === null) {
        return discarded;
      }

      return [
        {
          lifecycleId: editingLifecycleId,
          state: "editing",
          startedAt: isLifecycleId(editingLifecycleId)
            ? lifecycleStartedAt(editingLifecycleId)
            : null,
        },
        ...discarded,
      ];
    },

    async listVersions(id: string, lifecycleId: string | undefined): Promise<VersionSummary[]> {
      if (lifecycleId !== undefined && !isLifecycleId(lifecycleId)) {
        throw versionNotFound(id);
      }

      let targetLifecycle = lifecycleId;
      if (targetLifecycle === undefined) {
        const draft = await queryD1(() =>
          db
            .prepare("SELECT lifecycle_id FROM drafts WHERE article_id = ?")
            .bind(id)
            .first<{ lifecycle_id: string }>(),
        );
        if (!draft) {
          throw versionNotFound(id);
        }
        targetLifecycle = draft.lifecycle_id;
      }

      const result = await queryD1(() =>
        db
          .prepare(
            "SELECT id, actor, restored_from, created_at FROM versions WHERE article_id = ? AND lifecycle_id = ? ORDER BY seq DESC",
          )
          .bind(id, targetLifecycle)
          .all<VersionRow>(),
      );
      if (result.results.length === 0) {
        throw versionNotFound(id);
      }

      return result.results.map((row) => ({
        commit: row.id,
        committedDate: row.created_at,
        actor: actorValue(row.actor),
        restoredFrom: row.restored_from,
      }));
    },

    async readVersion(id: string, commit: string): Promise<VersionRecord> {
      const row = await queryD1(() =>
        db
          .prepare(
            "SELECT id, text, actor, restored_from, created_at FROM versions WHERE article_id = ? AND id = ?",
          )
          .bind(id, commit)
          .first<VersionWithTextRow>(),
      );
      if (!row) {
        throw versionNotFound(id);
      }

      return {
        commit: row.id,
        committedDate: row.created_at,
        actor: actorValue(row.actor),
        restoredFrom: row.restored_from,
        text: row.text,
      };
    },

    async publish(input: DraftPublishInput): Promise<string> {
      const commitOid = await gateway.createCommit({
        parentOid: input.mainOid,
        message: contentCommitMessage(
          { subject: input.subject, actor: input.actor },
          input.draft?.lifecycleId ?? null,
        ),
        files: [{ path: input.id, text: input.text }],
      });
      await jobs.run(
        {
          id: input.id,
          kind: "publish",
          commitOid,
          parentOid: input.mainOid,
          draftRevision: input.draft?.revision ?? null,
          removed: null,
          actor: input.actor,
        },
        input.assertStillProtected,
      );
      return commitOid;
    },

    async deleteFromMain(input: DraftDeleteInput): Promise<string> {
      const commitOid = await gateway.createCommit({
        parentOid: input.mainOid,
        message: contentCommitMessage({ subject: input.subject, actor: input.actor }, null),
        files: [{ path: input.id, text: null }],
      });
      await jobs.run({
        id: input.id,
        kind: "delete",
        commitOid,
        parentOid: input.mainOid,
        draftRevision: input.draft?.revision ?? null,
        removed: input.draft
          ? null
          : { text: input.mainText, lifecycleId: createLifecycleId(now()) },
        actor: input.actor,
      });
      return commitOid;
    },

    async updateMain(id: string, mainOid: string, commitOid: string): Promise<void> {
      await applyRefUpdates(
        gateway,
        id,
        [{ name: MAIN_REF, beforeOid: mainOid, afterOid: commitOid }],
        {
          sleep,
          beforeSend: () => assertWritableInD1(db, id),
        },
      );
    },
  };
}
