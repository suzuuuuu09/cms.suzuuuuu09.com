import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BACKUP_MANIFEST_PATH,
  backupVersionKey,
  backupVersionPath,
  parseBackupManifest,
} from "@/server/d1/backup-format";
import type { DraftsDatabase } from "@/server/d1/database";
import { DRAFT_REVISION_PREFIX } from "@/server/draft-store";
import { gitBlobOid, MigrationError } from "./migration";
import { type DumpRows, restoreDump, type RestoreSummary } from "./restore";

export interface Backup {
  createdAt: string;
  pending: number;
  rows: DumpRows;
}

function readBackupFile(backupDir: string, path: string): string {
  try {
    return readFileSync(join(backupDir, path), "utf8");
  } catch {
    throw new MigrationError("バックアップのファイルが足りません。何も変更していません。");
  }
}

export function readBackup(backupDir: string): Backup {
  const manifest = parseBackupManifest(readBackupFile(backupDir, BACKUP_MANIFEST_PATH));
  if (manifest === null) {
    throw new MigrationError("バックアップの一覧を読み取れませんでした。何も変更していません。");
  }

  const versions = manifest.versions.map(({ blob_oid: blobOid, ...version }) => {
    const text = readBackupFile(backupDir, backupVersionPath(version));
    if (gitBlobOid(text) !== blobOid) {
      throw new MigrationError(
        "バックアップの本文が、書き出したときと変わっています。何も変更していません。",
      );
    }
    return { ...version, text };
  });

  const textByVersion = new Map(
    versions.map((version) => [backupVersionKey(version.article_id, version.id), version.text]),
  );
  const drafts = manifest.drafts.map((draft) => {
    const versionId = draft.revision.slice(DRAFT_REVISION_PREFIX.length);
    const text = draft.text ?? textByVersion.get(backupVersionKey(draft.article_id, versionId));
    if (text === undefined) {
      throw new MigrationError("バックアップに下書きの本文がありません。何も変更していません。");
    }
    return { ...draft, text };
  });

  return {
    createdAt: manifest.created_at,
    pending: manifest.pending,
    rows: { versions, drafts, jobs: [] },
  };
}

export async function restoreBackup(
  db: DraftsDatabase,
  backup: Backup,
  options: { allowPartial: boolean },
  onProgress?: (done: number, total: number) => void,
): Promise<RestoreSummary> {
  if (backup.pending > 0 && !options.allowPartial) {
    throw new MigrationError(
      `バックアップに入っていない下書きか版が${backup.pending}件あります。入っている分だけを戻すには --allow-partial を付けてください。何も変更していません。`,
    );
  }
  return restoreDump(db, backup.rows, onProgress);
}
