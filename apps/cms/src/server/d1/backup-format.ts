import { z } from "zod";
import { encodeArticleIdForRef } from "../github/ref-names";

export const BACKUP_REF = "refs/heads/backup/d1";
export const BACKUP_MANIFEST_PATH = "manifest.json";

const backupVersionSchema = z.object({
  seq: z.number().int(),
  id: z.string().regex(/^[0-9a-f]{40}$/),
  article_id: z.string(),
  lifecycle_id: z.string(),
  actor: z.string(),
  restored_from: z.string().nullable(),
  created_at: z.string(),
  blob_oid: z.string(),
});

const backupDraftSchema = z.object({
  article_id: z.string(),
  revision: z.string(),
  /** `null` when the version named by `revision` holds the same text. */
  text: z.string().nullable(),
  lifecycle_id: z.string(),
  updated_at: z.string(),
  updated_by: z.string(),
});

const backupManifestSchema = z.object({
  format: z.literal(1),
  created_at: z.string(),
  /** Drafts and versions that were in D1 but are not in this backup yet. */
  pending: z.number().int(),
  drafts: z.array(backupDraftSchema),
  versions: z.array(backupVersionSchema),
});

export type BackupVersion = z.infer<typeof backupVersionSchema>;
export type BackupDraft = z.infer<typeof backupDraftSchema>;
export type BackupManifest = z.infer<typeof backupManifestSchema>;

export function backupVersionPath(version: { article_id: string; id: string }): string {
  return `versions/${encodeArticleIdForRef(version.article_id)}/${version.id}.md`;
}

export function backupVersionKey(articleId: string, versionId: string): string {
  return JSON.stringify([articleId, versionId]);
}

/** `null` instead of a parser error, whose message would quote article names into logs. */
export function parseBackupManifest(raw: string): BackupManifest | null {
  try {
    return backupManifestSchema.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}
