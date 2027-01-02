import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BACKUP_MANIFEST_PATH,
  type BackupDraft,
  type BackupVersion,
  backupVersionKey,
  backupVersionPath,
  parseBackupManifest,
} from "@/server/d1/backup-format";
import { type DraftsDatabase, readStoreMode } from "@/server/d1/database";
import { DRAFT_REVISION_PREFIX } from "@/server/draft-store";
import { gitBlobOid, MigrationError, MODE_GUARD, splitImportBatches } from "./migration";

const PAGE_SIZE = 10;

const TABLES = [
  {
    name: "versions",
    key: "seq",
    columns: [
      "seq",
      "id",
      "article_id",
      "lifecycle_id",
      "text",
      "actor",
      "restored_from",
      "created_at",
    ],
  },
  {
    name: "drafts",
    key: "article_id",
    columns: ["article_id", "revision", "text", "lifecycle_id", "updated_at", "updated_by"],
  },
] as const;

type VersionRow = Omit<BackupVersion, "blob_oid"> & { text: string };
type DraftRow = BackupDraft & { text: string };

export interface Backup {
  createdAt: string;
  pending: number;
  versions: VersionRow[];
  drafts: DraftRow[];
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

  return { createdAt: manifest.created_at, pending: manifest.pending, versions, drafts };
}

function rowValues(columns: readonly string[], row: object): string {
  const record = row as Record<string, unknown>;
  return JSON.stringify(columns.map((column) => record[column]));
}

async function countRows(db: DraftsDatabase, table: string): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return row?.n ?? 0;
}

async function assertEmptyTarget(db: DraftsDatabase): Promise<void> {
  if ((await readStoreMode(db)) === "d1") {
    throw new MigrationError("modeがd1のため復元を実行できません。何も変更していません。");
  }
  for (const table of ["drafts", "versions", "jobs"]) {
    if ((await countRows(db, table)) !== 0) {
      throw new MigrationError(
        "復元先が空ではありません。表だけを作った空のデータベースを指定してください。何も変更していません。",
      );
    }
  }
}

export async function restoreBackup(
  db: DraftsDatabase,
  backup: Backup,
  options: { allowPartial: boolean },
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  if (backup.pending > 0 && !options.allowPartial) {
    throw new MigrationError(
      `バックアップに入っていない下書きか版が${backup.pending}件あります。入っている分だけを戻すには --allow-partial を付けてください。何も変更していません。`,
    );
  }
  await assertEmptyTarget(db);

  const total = backup.versions.length + backup.drafts.length;
  let done = 0;
  for (const { name, columns } of TABLES) {
    const values = columns.map((_, index) => `json_extract(?1, '$[${index}]')`).join(", ");
    const sql = `INSERT INTO ${name} (${columns.join(", ")}) SELECT ${values} WHERE ${MODE_GUARD}`;
    const inserts = backup[name].map((row) => ({
      sql,
      params: [rowValues(columns, row)],
      expectChange: true,
    }));

    for (const batch of splitImportBatches(inserts)) {
      const results = await db.batch(
        batch.map((insert) => db.prepare(insert.sql).bind(...insert.params)),
      );
      if (results.length !== batch.length || results.some((result) => result.meta.changes !== 1)) {
        throw new MigrationError(
          "復元の途中でmodeが変わったか、書き込めなかったため止めました。このデータベースは使わないでください。",
        );
      }
      done += batch.length;
      onProgress?.(done, total);
    }
  }

  for (const { name, key, columns } of TABLES) {
    const expected = backup[name];
    let isMatched = (await countRows(db, name)) === expected.length;

    for (let start = 0; isMatched && start < expected.length; start += PAGE_SIZE) {
      const { results } = await db
        .prepare(
          `SELECT ${columns.join(", ")} FROM ${name} ORDER BY ${key} LIMIT ${PAGE_SIZE} OFFSET ${start}`,
        )
        .all<object>();
      isMatched = expected
        .slice(start, start + PAGE_SIZE)
        .every(
          (row, index) =>
            results[index] !== undefined &&
            rowValues(columns, results[index]) === rowValues(columns, row),
        );
    }

    if (!isMatched) {
      throw new MigrationError(
        "復元した内容がバックアップと一致しませんでした。このデータベースは使わないでください。",
      );
    }
  }
}
