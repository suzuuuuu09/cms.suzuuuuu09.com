import { DRAFT_REVISION_PREFIX } from "../draft-store";
import type { GitHubGateway } from "../github/gateway";
import { ZERO_OID } from "../github/ref-names";
import {
  BACKUP_MANIFEST_PATH,
  BACKUP_REF,
  type BackupDraft,
  type BackupManifest,
  type BackupVersion,
  backupVersionKey,
  backupVersionPath,
  parseBackupManifest,
} from "./backup-format";
import { type DraftsDatabase, queryD1, readStoreMode } from "./database";

const COMMIT_MESSAGE = "chore(backup): save drafts and history from D1";

// Each commit costs three GitHub requests, and Workers Free allows 50 subrequests per alarm (ADR-125).
const MAX_CONTENT_COMMITS = 9;
const MAX_COMMIT_BYTES = 2_000_000;
const MAX_COMMIT_FILES = 500;

interface VersionKeyRow {
  seq: number;
  id: string;
  article_id: string;
  lifecycle_id: string;
  bytes: number;
}

interface VersionRow extends Omit<BackupVersion, "blob_oid"> {
  text: string;
}

interface Snapshot {
  drafts: BackupDraft[];
  versions: VersionKeyRow[];
}

export interface BackupSummary {
  drafts: number;
  versions: number;
  added: number;
  pending: number;
}

async function assertModeIsD1(db: DraftsDatabase): Promise<void> {
  if ((await readStoreMode(db)) !== "d1") {
    throw new Error("Draft storage left D1 during the backup.");
  }
}

async function readSnapshot(db: DraftsDatabase): Promise<Snapshot> {
  const [drafts, versions] = await queryD1(() =>
    db.batch([
      db.prepare(
        `SELECT article_id, revision,
  CASE WHEN EXISTS (
    SELECT 1 FROM versions v
    WHERE v.article_id = d.article_id
      AND v.id = substr(d.revision, ${DRAFT_REVISION_PREFIX.length + 1})
      AND v.text = d.text
  ) THEN NULL ELSE d.text END AS text,
  lifecycle_id, updated_at, updated_by
FROM drafts d ORDER BY article_id`,
      ),
      db.prepare(
        "SELECT seq, id, article_id, lifecycle_id, octet_length(text) AS bytes FROM versions ORDER BY seq",
      ),
    ]),
  );

  return {
    drafts: drafts!.results as BackupDraft[],
    versions: versions!.results as VersionKeyRow[],
  };
}

async function readVersionTexts(
  db: DraftsDatabase,
  keys: readonly VersionKeyRow[],
): Promise<VersionRow[]> {
  const { results } = await queryD1(() =>
    db
      .prepare(
        `SELECT seq, id, article_id, lifecycle_id, text, actor, restored_from, created_at
FROM versions WHERE seq IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(keys.map((key) => key.seq)))
      .all<VersionRow>(),
  );

  const wanted = new Set(keys.map((key) => backupVersionKey(key.article_id, key.id)));
  return results.filter((row) => wanted.has(backupVersionKey(row.article_id, row.id)));
}

function draftVersionKey(draft: BackupDraft): string {
  return backupVersionKey(draft.article_id, draft.revision.slice(DRAFT_REVISION_PREFIX.length));
}

function splitIntoCommits(versions: readonly VersionKeyRow[]): VersionKeyRow[][] {
  const commits: VersionKeyRow[][] = [];
  let current: VersionKeyRow[] = [];
  let currentBytes = 0;

  for (const version of versions) {
    const isFull =
      currentBytes + version.bytes > MAX_COMMIT_BYTES || current.length >= MAX_COMMIT_FILES;
    if (current.length > 0 && isFull) {
      commits.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(version);
    currentBytes += version.bytes;
  }

  if (current.length > 0) {
    commits.push(current);
  }
  return commits;
}

async function gitBlobOid(text: string): Promise<string> {
  const encoder = new TextEncoder();
  const body = encoder.encode(text);
  const header = encoder.encode(`blob ${body.byteLength}\0`);
  const blob = new Uint8Array(header.byteLength + body.byteLength);
  blob.set(header);
  blob.set(body, header.byteLength);

  const digest = await crypto.subtle.digest("SHA-1", blob);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readPreviousVersions(
  gateway: GitHubGateway,
  headOid: string | null,
): Promise<Map<string, BackupVersion>> {
  if (headOid === null) {
    return new Map();
  }

  const raw = await gateway.readTextFile(headOid, BACKUP_MANIFEST_PATH);
  const manifest = raw === null ? null : parseBackupManifest(raw);
  if (manifest === null) {
    throw new Error("The manifest on the backup branch is missing or unreadable.");
  }
  return new Map(
    manifest.versions.map((version) => [backupVersionKey(version.article_id, version.id), version]),
  );
}

/**
 * Adds what D1 gained since the last backup to the backup branch. Texts are read after the
 * snapshot, which is safe because a stored version never changes (ADR-125). Returns `null`,
 * without contacting GitHub, unless drafts live in D1.
 */
export async function backUpDrafts(
  gateway: GitHubGateway,
  db: DraftsDatabase,
  now: () => Date = () => new Date(),
): Promise<BackupSummary | null> {
  if ((await readStoreMode(db)) !== "d1") {
    return null;
  }

  const createdAt = now().toISOString();
  const snapshot = await readSnapshot(db);

  const branchOid = await gateway.readRef(BACKUP_REF);
  const previous = await readPreviousVersions(gateway, branchOid);

  const saved = new Map<string, BackupVersion>();
  const missing: VersionKeyRow[] = [];
  for (const version of snapshot.versions) {
    const key = backupVersionKey(version.article_id, version.id);
    const known = previous.get(key);
    if (known?.lifecycle_id === version.lifecycle_id) {
      saved.set(key, { ...known, seq: version.seq });
    } else {
      missing.push(version);
    }
  }

  const currentDraftKeys = new Set(snapshot.drafts.map(draftVersionKey));
  const isCurrentDraft = (version: VersionKeyRow) =>
    currentDraftKeys.has(backupVersionKey(version.article_id, version.id));
  const draftsFirst = [
    ...missing.filter(isCurrentDraft),
    ...missing.filter((version) => !isCurrentDraft(version)),
  ];

  let headOid = branchOid;
  let added = 0;
  for (const keys of splitIntoCommits(draftsFirst).slice(0, MAX_CONTENT_COMMITS)) {
    const rows = await readVersionTexts(db, keys);
    await assertModeIsD1(db);
    if (rows.length === 0) {
      continue;
    }

    headOid = await gateway.createCommit({
      parentOid: headOid,
      message: COMMIT_MESSAGE,
      files: rows.map((row) => ({ path: backupVersionPath(row), text: row.text })),
    });
    for (const { text, ...version } of rows) {
      saved.set(backupVersionKey(version.article_id, version.id), {
        ...version,
        blob_oid: await gitBlobOid(text),
      });
    }
    added += rows.length;
  }

  const drafts = snapshot.drafts.filter(
    (draft) => draft.text !== null || saved.has(draftVersionKey(draft)),
  );
  const versions = [...saved.values()].sort((a, b) => a.seq - b.seq);
  const pending =
    snapshot.drafts.length - drafts.length + (snapshot.versions.length - versions.length);
  const manifest: BackupManifest = { format: 1, created_at: createdAt, pending, drafts, versions };

  await assertModeIsD1(db);
  const afterOid = await gateway.createCommit({
    parentOid: headOid,
    message: COMMIT_MESSAGE,
    files: [{ path: BACKUP_MANIFEST_PATH, text: `${JSON.stringify(manifest)}\n` }],
  });
  await gateway.updateRefs([{ name: BACKUP_REF, beforeOid: branchOid ?? ZERO_OID, afterOid }], () =>
    assertModeIsD1(db),
  );

  return { drafts: drafts.length, versions: versions.length, added, pending };
}
