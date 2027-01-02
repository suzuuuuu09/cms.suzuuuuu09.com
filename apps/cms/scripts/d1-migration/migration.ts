import { createHash } from "node:crypto";
import { type CmsActorType, validateArticleId } from "@cms/api-contract/schemas";
import { z } from "zod";
import type { DraftsDatabase, DraftsPreparedStatement } from "@/server/d1/database";
import { readStoreMode } from "@/server/d1/database";
import { DRAFT_REVISION_PREFIX, draftRevision } from "@/server/draft-store";
import {
  actorOf,
  applyRefUpdates,
  contentCommitMessage,
  readLifecycleCommits,
} from "@/server/github/draft-store";
import {
  GitHubError,
  type GitHubGateway,
  type NewCommit,
  type RefUpdate,
} from "@/server/github/gateway";
import {
  createLifecycleId,
  decodeArticleIdFromRef,
  draftRefName,
  HISTORY_REF_PREFIX,
  historyRefName,
  lifecycleIdOf,
  parseHistoryRefName,
  RESTORED_FROM_TRAILER,
  trailerOf,
  ZERO_OID,
} from "@/server/github/ref-names";

const DRAFT_REF_PREFIX = "refs/heads/draft/";
const READ_FILES_BATCH_SIZE = 10;
const D1_TEXT_PAGE_SIZE = 10;
const D1_ID_PAGE_SIZE = 1000;
const IMPORT_BATCH_MAX_STATEMENTS = 50;
const IMPORT_BATCH_MAX_BYTES = 1_000_000;
const OVERSIZED_BYTES = 500_000;
const CREATE_COMMIT_MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_AFTER_SECONDS = 60;
export const MODE_GUARD = "(SELECT mode FROM store_state WHERE id = 1) IN ('github', 'frozen')";

const pairSchema = z.tuple([z.string(), z.string()]);

export const migrationManifestSchema = z.object({
  databaseId: z.string().min(1),
  repository: z.string().min(1),
  complete: z.boolean(),
  refs: z.record(z.string(), z.string()),
  drafts: z.array(pairSchema),
  versions: z.array(pairSchema),
});

export type MigrationManifest = z.infer<typeof migrationManifestSchema>;

export interface ManifestStore {
  read(): Promise<unknown | null>;
  write(manifest: MigrationManifest): Promise<void>;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

export interface MigrationDeps {
  github: GitHubGateway;
  db: DraftsDatabase;
  manifest: ManifestStore;
  databaseId: string;
  repository: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  onProgress?: (done: number, total: number) => void;
  onWait?: (seconds: number) => void;
  onTargetUnchecked?: () => void;
}

export interface SideCounts {
  drafts: number;
  closed: number;
  versions: number;
  totalBytes: number;
  maxBytes: number;
  oversized: number;
}

export interface ImportSummary extends SideCounts {
  ignoredRefs: number;
}

export interface VerifyResult {
  github: SideCounts;
  d1: SideCounts;
  mismatched: number;
  matched: boolean;
  ignoredRefs: number;
}

export interface CheckRefsResult {
  matched: boolean;
  mismatched: number;
}

export interface WriteBackSummary {
  writtenVersions: number;
  updatedLifecycles: number;
  unchangedLifecycles: number;
}

interface Version {
  id: string;
  text: string;
  actor: CmsActorType;
  restoredFrom: string | null;
  createdAt: string;
}

interface GitHubVersion extends Version {
  blobOid: string;
}

interface GitHubLifecycle {
  articleId: string;
  lifecycleId: string | null;
  state: "editing" | "closed";
  headOid: string;
  versions: GitHubVersion[];
}

interface D1Lifecycle {
  articleId: string;
  lifecycleId: string;
  state: "editing" | "closed";
  revision: string | null;
  versions: Version[];
}

interface GitHubState {
  refs: Record<string, string>;
  lifecycles: GitHubLifecycle[];
  ignoredRefs: number;
}

interface D1RawSets {
  draftPairs: Array<[string, string]>;
  versionPairs: Array<[string, string]>;
}

interface D1State extends D1RawSets {
  lifecycles: D1Lifecycle[];
}

interface DraftRow {
  article_id: string;
  revision: string;
  text: string;
  lifecycle_id: string;
  updated_at: string;
  updated_by: string;
}

interface VersionRow {
  seq: number | string;
  id: string;
  article_id: string;
  lifecycle_id: string;
  text: string;
  actor: string;
  restored_from: string | null;
  created_at: string;
}

interface InsertStatement {
  sql: string;
  params: string[];
  expectChange: boolean;
  expectRow?: boolean;
}

export function gitBlobOid(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function actorValue(raw: string): CmsActorType {
  return raw === "cli" ? "cli" : "web";
}

function normalizeIsoDate(raw: string): string {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new MigrationError("版の作成日時を読み取れませんでした。");
  }
  return parsed.toISOString();
}

function toGitCommitDate(iso: string): string {
  return `${normalizeIsoDate(iso).slice(0, 19)}Z`;
}

function pairKey(pair: [string, string]): string {
  return JSON.stringify(pair);
}

function toPairSet(pairs: Array<[string, string]>): Set<string> {
  return new Set(pairs.map(pairKey));
}

function samePairSet(a: Array<[string, string]>, b: Array<[string, string]>): boolean {
  const setA = toPairSet(a);
  const setB = toPairSet(b);
  if (setA.size !== setB.size) {
    return false;
  }
  for (const key of setA) {
    if (!setB.has(key)) {
      return false;
    }
  }
  return true;
}

function isSubsetPairSet(sub: Array<[string, string]>, sup: Array<[string, string]>): boolean {
  const supSet = toPairSet(sup);
  for (const pair of sub) {
    if (!supSet.has(pairKey(pair))) {
      return false;
    }
  }
  return true;
}

function unionPairs(
  a: Array<[string, string]>,
  b: Array<[string, string]>,
): Array<[string, string]> {
  const map = new Map<string, [string, string]>();
  for (const pair of [...a, ...b]) {
    map.set(pairKey(pair), pair);
  }
  return [...map.values()];
}

function lifecyclePairKey(articleId: string, lifecycleId: string): string {
  return JSON.stringify([articleId, lifecycleId]);
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sameVersion(d1Version: Version, ghVersion: GitHubVersion): boolean {
  return (
    gitBlobOid(d1Version.text) === ghVersion.blobOid &&
    d1Version.actor === ghVersion.actor &&
    toGitCommitDate(d1Version.createdAt) === toGitCommitDate(ghVersion.createdAt)
  );
}

function countSide(
  lifecycles: Array<{ state: "editing" | "closed"; versions: Version[] }>,
): SideCounts {
  let drafts = 0;
  let closed = 0;
  let versions = 0;
  let totalBytes = 0;
  let maxBytes = 0;
  let oversized = 0;

  for (const lifecycle of lifecycles) {
    if (lifecycle.state === "editing") {
      drafts += 1;
    } else {
      closed += 1;
    }
    for (const version of lifecycle.versions) {
      const size = utf8Bytes(version.text);
      versions += 1;
      totalBytes += size;
      if (size > maxBytes) {
        maxBytes = size;
      }
      if (size > OVERSIZED_BYTES) {
        oversized += 1;
      }
    }
  }

  return { drafts, closed, versions, totalBytes, maxBytes, oversized };
}

async function listAllRefs(github: GitHubGateway): Promise<{
  draftRefs: Array<{ name: string; oid: string }>;
  historyRefs: Array<{ name: string; oid: string }>;
  refs: Record<string, string>;
}> {
  const [draftRefs, historyRefs] = await Promise.all([
    github.listRefs(DRAFT_REF_PREFIX),
    github.listRefs(HISTORY_REF_PREFIX),
  ]);

  const refs: Record<string, string> = {};
  for (const ref of [...draftRefs, ...historyRefs]) {
    refs[ref.name] = ref.oid;
  }

  return { draftRefs, historyRefs, refs };
}

async function readFilesInChunks(
  github: GitHubGateway,
  requests: Array<{ commitOid: string; path: string }>,
) {
  const results = [];
  for (let i = 0; i < requests.length; i += READ_FILES_BATCH_SIZE) {
    const chunk = requests.slice(i, i + READ_FILES_BATCH_SIZE);
    results.push(...(await github.readFiles(chunk)));
  }
  return results;
}

async function readGitHubState(github: GitHubGateway): Promise<GitHubState> {
  const { draftRefs, historyRefs, refs } = await listAllRefs(github);
  let ignoredRefs = 0;

  const targets: Array<{
    articleId: string;
    state: "editing" | "closed";
    headOid: string;
    refLifecycleId: string | null;
  }> = [];

  for (const ref of draftRefs) {
    const articleId = decodeArticleIdFromRef(ref.name.slice(DRAFT_REF_PREFIX.length));
    if (!validateArticleId(articleId).ok) {
      ignoredRefs += 1;
      continue;
    }
    targets.push({ articleId, state: "editing", headOid: ref.oid, refLifecycleId: null });
  }

  for (const ref of historyRefs) {
    const parsed = parseHistoryRefName(ref.name);
    if (!parsed || !validateArticleId(parsed.articleId).ok) {
      ignoredRefs += 1;
      continue;
    }
    targets.push({
      articleId: parsed.articleId,
      state: "closed",
      headOid: ref.oid,
      refLifecycleId: parsed.lifecycleId,
    });
  }

  const lifecycles: GitHubLifecycle[] = [];
  const seenLifecycleKeys = new Set<string>();
  const seenEditingArticles = new Set<string>();

  for (const target of targets) {
    const commits = (await readLifecycleCommits(github, target.headOid)).reverse();
    if (commits.length === 0) {
      throw new MigrationError("GitHubに版が0件のライフサイクルがありました。");
    }

    const reads = await readFilesInChunks(
      github,
      commits.map((commit) => ({ commitOid: commit.oid, path: target.articleId })),
    );

    const versions: GitHubVersion[] = [];
    for (let i = 0; i < reads.length; i += 1) {
      const read = reads[i];
      if (!read) {
        throw new MigrationError("GitHubのコミットを読み取れませんでした。");
      }
      if (!read.file) {
        if (i === 0) {
          continue;
        }
        throw new MigrationError("GitHubのライフサイクル途中の版にファイルがありませんでした。");
      }
      if (gitBlobOid(read.file.text) !== read.file.blobOid) {
        throw new MigrationError("GitHubから読んだ本文のblob OIDが一致しませんでした。");
      }
      versions.push({
        id: read.commitOid,
        text: read.file.text,
        blobOid: read.file.blobOid,
        actor: actorOf(read.message),
        restoredFrom: trailerOf(read.message, RESTORED_FROM_TRAILER),
        createdAt: normalizeIsoDate(read.committedDate),
      });
    }

    if (versions.length === 0) {
      throw new MigrationError("GitHubに有効な版が0件のライフサイクルがありました。");
    }

    const headRead = reads.at(-1);
    const lifecycleId = headRead ? lifecycleIdOf(headRead.message) : null;
    if (target.state === "closed" && lifecycleId !== target.refLifecycleId) {
      throw new MigrationError("GitHubの履歴のref名と、中のライフサイクルIDが一致しませんでした。");
    }

    if (target.state === "editing") {
      if (seenEditingArticles.has(target.articleId)) {
        throw new MigrationError("同じ記事に編集中の下書きが複数見つかりました。");
      }
      seenEditingArticles.add(target.articleId);
    }

    if (lifecycleId !== null) {
      const key = lifecyclePairKey(target.articleId, lifecycleId);
      if (seenLifecycleKeys.has(key)) {
        throw new MigrationError("同じ記事に同じライフサイクルIDが重複しています。");
      }
      seenLifecycleKeys.add(key);
    }

    lifecycles.push({
      articleId: target.articleId,
      lifecycleId,
      state: target.state,
      headOid: target.headOid,
      versions,
    });
  }

  return { refs, lifecycles, ignoredRefs };
}

async function readPagedRows<T>(
  db: DraftsDatabase,
  pageSize: number,
  firstSql: string,
  nextSql: string,
  cursorOf: (row: T) => string,
): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | null = null;

  for (;;) {
    const statement = cursor === null ? db.prepare(firstSql) : db.prepare(nextSql).bind(cursor);
    const result = await statement.all<T>();
    if (result.results.length === 0) {
      break;
    }
    rows.push(...result.results);
    if (result.results.length < pageSize) {
      break;
    }
    const last = result.results.at(-1);
    if (!last) {
      break;
    }
    cursor = cursorOf(last);
  }

  return rows;
}

async function readD1RawSets(db: DraftsDatabase): Promise<D1RawSets> {
  const drafts = await readPagedRows<{ article_id: string; revision: string }>(
    db,
    D1_ID_PAGE_SIZE,
    `SELECT article_id, revision FROM drafts ORDER BY article_id ASC LIMIT ${D1_ID_PAGE_SIZE}`,
    `SELECT article_id, revision FROM drafts WHERE article_id > ? ORDER BY article_id ASC LIMIT ${D1_ID_PAGE_SIZE}`,
    (row) => row.article_id,
  );
  const versions = await readPagedRows<{ seq: number | string; article_id: string; id: string }>(
    db,
    D1_ID_PAGE_SIZE,
    `SELECT seq, article_id, id FROM versions ORDER BY seq ASC LIMIT ${D1_ID_PAGE_SIZE}`,
    `SELECT seq, article_id, id FROM versions WHERE seq > CAST(? AS INTEGER) ORDER BY seq ASC LIMIT ${D1_ID_PAGE_SIZE}`,
    (row) => String(row.seq),
  );

  return {
    draftPairs: drafts.map((row) => [row.article_id, row.revision]),
    versionPairs: versions.map((row) => [row.article_id, row.id]),
  };
}

async function readD1State(db: DraftsDatabase): Promise<D1State> {
  const drafts = await readPagedRows<DraftRow>(
    db,
    D1_TEXT_PAGE_SIZE,
    `SELECT article_id, revision, text, lifecycle_id, updated_at, updated_by FROM drafts ORDER BY article_id ASC LIMIT ${D1_TEXT_PAGE_SIZE}`,
    `SELECT article_id, revision, text, lifecycle_id, updated_at, updated_by FROM drafts WHERE article_id > ? ORDER BY article_id ASC LIMIT ${D1_TEXT_PAGE_SIZE}`,
    (row) => row.article_id,
  );
  const versions = await readPagedRows<VersionRow>(
    db,
    D1_TEXT_PAGE_SIZE,
    `SELECT seq, id, article_id, lifecycle_id, text, actor, restored_from, created_at FROM versions ORDER BY seq ASC LIMIT ${D1_TEXT_PAGE_SIZE}`,
    `SELECT seq, id, article_id, lifecycle_id, text, actor, restored_from, created_at FROM versions WHERE seq > CAST(? AS INTEGER) ORDER BY seq ASC LIMIT ${D1_TEXT_PAGE_SIZE}`,
    (row) => String(row.seq),
  );

  const lifecycleMap = new Map<string, D1Lifecycle>();
  const versionByArticleAndId = new Map<string, { lifecycleId: string; version: Version }>();
  for (const row of versions) {
    const key = lifecyclePairKey(row.article_id, row.lifecycle_id);
    let lifecycle = lifecycleMap.get(key);
    if (!lifecycle) {
      lifecycle = {
        articleId: row.article_id,
        lifecycleId: row.lifecycle_id,
        state: "closed",
        revision: null,
        versions: [],
      };
      lifecycleMap.set(key, lifecycle);
    }
    const version: Version = {
      id: row.id,
      text: row.text,
      actor: actorValue(row.actor),
      restoredFrom: row.restored_from,
      createdAt: normalizeIsoDate(row.created_at),
    };
    lifecycle.versions.push(version);
    versionByArticleAndId.set(lifecyclePairKey(row.article_id, row.id), {
      lifecycleId: row.lifecycle_id,
      version,
    });
  }

  for (const draft of drafts) {
    const versionId = draft.revision.startsWith(DRAFT_REVISION_PREFIX)
      ? draft.revision.slice(DRAFT_REVISION_PREFIX.length)
      : "";
    if (!/^[0-9a-f]{40}$/.test(versionId)) {
      throw new MigrationError("D1の下書きの版番号の形式が不正です。");
    }
    const updatedAt = normalizeIsoDate(draft.updated_at);
    const updatedBy = actorValue(draft.updated_by);

    const key = lifecyclePairKey(draft.article_id, draft.lifecycle_id);
    let lifecycle = lifecycleMap.get(key);
    const existing = versionByArticleAndId.get(lifecyclePairKey(draft.article_id, versionId));

    if (existing) {
      if (existing.lifecycleId !== draft.lifecycle_id) {
        throw new MigrationError("D1の下書きと同じIDの版が別のライフサイクルにあります。");
      }
      if (!lifecycle || lifecycle.versions.at(-1)?.id !== versionId) {
        throw new MigrationError("D1の下書きと同じIDの版が最後の版ではありません。");
      }
      if (draft.text !== existing.version.text) {
        throw new MigrationError("D1の下書きと最後の版の内容が一致しません。");
      }
      if (updatedAt !== existing.version.createdAt || updatedBy !== existing.version.actor) {
        throw new MigrationError("D1の下書きと最後の版の日時または保存元が一致しません。");
      }
    } else {
      if (!lifecycle) {
        lifecycle = {
          articleId: draft.article_id,
          lifecycleId: draft.lifecycle_id,
          state: "editing",
          revision: draft.revision,
          versions: [],
        };
        lifecycleMap.set(key, lifecycle);
      }
      lifecycle.versions.push({
        id: versionId,
        text: draft.text,
        actor: updatedBy,
        restoredFrom: null,
        createdAt: updatedAt,
      });
    }

    lifecycle.state = "editing";
    lifecycle.revision = draft.revision;
  }

  return {
    lifecycles: [...lifecycleMap.values()],
    draftPairs: drafts.map((row) => [row.article_id, row.revision]),
    versionPairs: versions.map((row) => [row.article_id, row.id]),
  };
}

async function hasAnyJob(db: DraftsDatabase): Promise<boolean> {
  const row = await db.prepare("SELECT 1 AS ok FROM jobs LIMIT 1").first<{ ok: number }>();
  return row !== null;
}

function countOutOfOrderLifecycles(lifecycles: D1Lifecycle[]): number {
  const latestByArticle = new Map<string, string>();
  let outOfOrder = 0;

  for (const { articleId, lifecycleId } of lifecycles) {
    const latest = latestByArticle.get(articleId);
    if (latest !== undefined && lifecycleId < latest) {
      outOfOrder += 1;
    } else {
      latestByArticle.set(articleId, lifecycleId);
    }
  }

  return outOfOrder;
}

async function readManifestChecked(
  deps: Pick<MigrationDeps, "manifest" | "databaseId" | "repository">,
): Promise<MigrationManifest | null> {
  let raw: unknown | null;
  try {
    raw = await deps.manifest.read();
  } catch {
    throw new MigrationError(
      "manifestを読み取れませんでした。取り込み後の編集がある可能性があるため、何も変更していません。",
    );
  }
  if (raw === null) {
    return null;
  }

  const parsed = migrationManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new MigrationError(
      "manifestの形式が不正です。取り込み後の編集がある可能性があるため、何も変更していません。",
    );
  }
  if (parsed.data.databaseId !== deps.databaseId || parsed.data.repository !== deps.repository) {
    throw new MigrationError(
      "manifestの対象データベースまたはリポジトリが一致しません。何も変更していません。",
    );
  }
  return parsed.data;
}

async function checkManifestTarget(
  deps: Pick<MigrationDeps, "manifest" | "databaseId" | "repository" | "onTargetUnchecked">,
): Promise<void> {
  const manifest = await readManifestChecked(deps);
  if (manifest === null) {
    deps.onTargetUnchecked?.();
  }
}

export function splitImportBatches(statements: InsertStatement[]): InsertStatement[][] {
  const batches: InsertStatement[][] = [];
  let current: InsertStatement[] = [];
  let currentBytes = 0;

  for (const statement of statements) {
    const stmtBytes = statement.params.reduce((sum, param) => sum + utf8Bytes(param), 0);
    if (
      current.length > 0 &&
      (current.length >= IMPORT_BATCH_MAX_STATEMENTS ||
        currentBytes + stmtBytes > IMPORT_BATCH_MAX_BYTES)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(statement);
    currentBytes += stmtBytes;
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export async function importDrafts(deps: MigrationDeps): Promise<ImportSummary> {
  const now = deps.now ?? (() => new Date());

  const mode = await readStoreMode(deps.db);
  if (mode === "d1") {
    throw new MigrationError("modeがd1のため取り込みを実行できません。何も変更していません。");
  }
  if (await hasAnyJob(deps.db)) {
    throw new MigrationError(
      "未完了のjobsがあるため取り込みを実行できません。何も変更していません。",
    );
  }

  const currentD1 = await readD1RawSets(deps.db);
  const isD1Empty = currentD1.draftPairs.length === 0 && currentD1.versionPairs.length === 0;
  const manifest = await readManifestChecked(deps);

  if (!isD1Empty) {
    if (!manifest) {
      throw new MigrationError(
        "D1が空ではないのにmanifestがありません。取り込み後の編集がある可能性があるため、何も変更していません。",
      );
    }
    if (manifest.complete) {
      if (
        !samePairSet(currentD1.draftPairs, manifest.drafts) ||
        !samePairSet(currentD1.versionPairs, manifest.versions)
      ) {
        throw new MigrationError(
          "D1の内容が前回のmanifestと一致しません。取り込み後の編集がある可能性があるため、何も変更していません。",
        );
      }
    } else if (
      !isSubsetPairSet(currentD1.draftPairs, manifest.drafts) ||
      !isSubsetPairSet(currentD1.versionPairs, manifest.versions)
    ) {
      throw new MigrationError(
        "D1に前回の取り込み対象外の行があります。取り込み後の編集がある可能性があるため、何も変更していません。",
      );
    }
  }

  const githubState = await readGitHubState(deps.github);
  const resolvedLifecycles = githubState.lifecycles
    .map((lifecycle) => ({
      ...lifecycle,
      lifecycleId: lifecycle.lifecycleId ?? createLifecycleId(now()),
    }))
    .sort(
      (a, b) =>
        compareStrings(a.lifecycleId, b.lifecycleId) || compareStrings(a.articleId, b.articleId),
    );

  const expectedDrafts: Array<[string, string]> = [];
  const expectedVersions: Array<[string, string]> = [];
  const statements: InsertStatement[] = [
    { sql: `DELETE FROM drafts WHERE ${MODE_GUARD}`, params: [], expectChange: false },
    { sql: `DELETE FROM versions WHERE ${MODE_GUARD}`, params: [], expectChange: false },
  ];

  for (const lifecycle of resolvedLifecycles) {
    for (const version of lifecycle.versions) {
      expectedVersions.push([lifecycle.articleId, version.id]);
      statements.push({
        sql: `INSERT INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at)
SELECT ?, ?, ?, ?, ?, NULLIF(?, ''), ?
WHERE ${MODE_GUARD}`,
        params: [
          version.id,
          lifecycle.articleId,
          lifecycle.lifecycleId,
          version.text,
          version.actor,
          version.restoredFrom ?? "",
          version.createdAt,
        ],
        expectChange: true,
      });
    }
  }

  for (const lifecycle of resolvedLifecycles) {
    if (lifecycle.state !== "editing") {
      continue;
    }
    const last = lifecycle.versions.at(-1);
    if (!last) {
      throw new MigrationError("編集中のライフサイクルに版がありません。");
    }
    const revision = draftRevision(lifecycle.headOid);
    expectedDrafts.push([lifecycle.articleId, revision]);
    statements.push({
      sql: `INSERT INTO drafts (article_id, revision, text, lifecycle_id, updated_at, updated_by)
SELECT ?, ?, ?, ?, ?, ?
WHERE ${MODE_GUARD}`,
      params: [
        lifecycle.articleId,
        revision,
        last.text,
        lifecycle.lifecycleId,
        last.createdAt,
        last.actor,
      ],
      expectChange: true,
    });
  }

  if (expectedVersions.length === 0 && expectedDrafts.length === 0) {
    statements.push({
      sql: `SELECT 1 AS ok WHERE ${MODE_GUARD}`,
      params: [],
      expectChange: false,
      expectRow: true,
    });
  }

  await deps.manifest.write({
    databaseId: deps.databaseId,
    repository: deps.repository,
    complete: false,
    refs: githubState.refs,
    drafts: unionPairs(currentD1.draftPairs, expectedDrafts),
    versions: unionPairs(currentD1.versionPairs, expectedVersions),
  });

  const batches = splitImportBatches(statements);
  for (let i = 0; i < batches.length; i += 1) {
    const batch = batches[i]!;
    const prepared: DraftsPreparedStatement[] = batch.map((stmt) =>
      stmt.params.length > 0
        ? deps.db.prepare(stmt.sql).bind(...stmt.params)
        : deps.db.prepare(stmt.sql),
    );
    const results = await deps.db.batch(prepared);
    for (let j = 0; j < batch.length; j += 1) {
      const spec = batch[j]!;
      const result = results[j];
      if (spec.expectChange && result?.meta.changes !== 1) {
        throw new MigrationError(
          "D1への取り込みが途中で拒否されました。modeが変わった可能性があります。",
        );
      }
      if (spec.expectRow && result?.results.length !== 1) {
        throw new MigrationError(
          "D1への取り込みが途中で拒否されました。modeが変わった可能性があります。",
        );
      }
    }
    deps.onProgress?.(i + 1, batches.length);
  }

  const verified = await readD1RawSets(deps.db);
  if (
    !samePairSet(verified.draftPairs, expectedDrafts) ||
    !samePairSet(verified.versionPairs, expectedVersions)
  ) {
    throw new MigrationError("取り込み後にD1を読み直しましたが、内容が一致しませんでした。");
  }

  await deps.manifest.write({
    databaseId: deps.databaseId,
    repository: deps.repository,
    complete: true,
    refs: githubState.refs,
    drafts: expectedDrafts,
    versions: expectedVersions,
  });

  return {
    ...countSide(resolvedLifecycles),
    ignoredRefs: githubState.ignoredRefs,
  };
}

export async function verifyMigration(
  deps: MigrationDeps,
  options: { after: "import" | "write-back" },
): Promise<VerifyResult> {
  await checkManifestTarget(deps);

  const [githubState, d1State] = await Promise.all([
    readGitHubState(deps.github),
    readD1State(deps.db),
  ]);

  const d1ByKey = new Map<string, D1Lifecycle>();
  for (const lifecycle of d1State.lifecycles) {
    d1ByKey.set(lifecyclePairKey(lifecycle.articleId, lifecycle.lifecycleId), lifecycle);
  }

  const matchedD1Keys = new Set<string>();
  let mismatched = options.after === "import" ? countOutOfOrderLifecycles(d1State.lifecycles) : 0;

  const nonNullGitHub = githubState.lifecycles.filter((l) => l.lifecycleId !== null);
  const nullGitHub = githubState.lifecycles.filter((l) => l.lifecycleId === null);

  function lifecyclesMatch(d1L: D1Lifecycle, ghL: GitHubLifecycle): boolean {
    if (d1L.state !== ghL.state || d1L.versions.length !== ghL.versions.length) {
      return false;
    }
    if (options.after === "import" && d1L.state === "editing") {
      if (d1L.revision !== draftRevision(ghL.headOid)) {
        return false;
      }
    }
    for (let i = 0; i < d1L.versions.length; i += 1) {
      const d1V = d1L.versions[i]!;
      const ghV = ghL.versions[i]!;
      if (!sameVersion(d1V, ghV)) {
        return false;
      }
      if (options.after === "import") {
        if (d1V.id !== ghV.id || d1V.restoredFrom !== ghV.restoredFrom) {
          return false;
        }
      }
    }
    return true;
  }

  for (const ghL of nonNullGitHub) {
    const key = lifecyclePairKey(ghL.articleId, ghL.lifecycleId!);
    const d1L = d1ByKey.get(key);
    if (!d1L) {
      mismatched += 1;
      continue;
    }
    matchedD1Keys.add(key);
    if (!lifecyclesMatch(d1L, ghL)) {
      mismatched += 1;
    }
  }

  for (const ghL of nullGitHub) {
    const candidate =
      ghL.state === "editing"
        ? d1State.lifecycles.find(
            (d1L) =>
              d1L.articleId === ghL.articleId &&
              d1L.state === "editing" &&
              !matchedD1Keys.has(lifecyclePairKey(d1L.articleId, d1L.lifecycleId)),
          )
        : undefined;
    if (!candidate) {
      mismatched += 1;
      continue;
    }
    matchedD1Keys.add(lifecyclePairKey(candidate.articleId, candidate.lifecycleId));
    if (!lifecyclesMatch(candidate, ghL)) {
      mismatched += 1;
    }
  }

  for (const d1L of d1State.lifecycles) {
    if (!matchedD1Keys.has(lifecyclePairKey(d1L.articleId, d1L.lifecycleId))) {
      mismatched += 1;
    }
  }

  const matched = mismatched === 0;
  if (options.after === "write-back" && matched) {
    await deps.manifest.write({
      databaseId: deps.databaseId,
      repository: deps.repository,
      complete: true,
      refs: githubState.refs,
      drafts: d1State.draftPairs,
      versions: d1State.versionPairs,
    });
  }

  return {
    github: countSide(githubState.lifecycles),
    d1: countSide(d1State.lifecycles),
    mismatched,
    matched,
    ignoredRefs: githubState.ignoredRefs,
  };
}

export async function checkRefs(
  deps: Pick<MigrationDeps, "github" | "manifest" | "databaseId" | "repository">,
): Promise<CheckRefsResult> {
  const manifest = await readManifestChecked(deps);
  if (!manifest || !manifest.complete) {
    throw new MigrationError("完了済みのmanifestが見つからないためrefを比較できません。");
  }

  const { refs } = await listAllRefs(deps.github);
  const allNames = new Set([...Object.keys(manifest.refs), ...Object.keys(refs)]);
  let mismatched = 0;
  for (const name of allNames) {
    if (manifest.refs[name] !== refs[name]) {
      mismatched += 1;
    }
  }

  return { matched: mismatched === 0, mismatched };
}

async function assertFrozenAndNoJobs(db: DraftsDatabase): Promise<void> {
  const mode = await readStoreMode(db);
  if (mode !== "frozen") {
    throw new MigrationError("modeがfrozenではないため書き戻しを中止しました。");
  }
  if (await hasAnyJob(db)) {
    throw new MigrationError("未完了のjobsがあるため書き戻しを中止しました。");
  }
}

async function createCommitWithRetry(
  github: GitHubGateway,
  commit: NewCommit,
  sleep: (ms: number) => Promise<void>,
  onWait: MigrationDeps["onWait"],
): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await github.createCommit(commit);
    } catch (error) {
      if (
        error instanceof GitHubError &&
        error.kind === "unavailable" &&
        attempt < CREATE_COMMIT_MAX_ATTEMPTS
      ) {
        const seconds = error.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS;
        onWait?.(seconds);
        await sleep(seconds * 1000);
        continue;
      }
      throw error;
    }
  }
}

export async function writeBack(deps: MigrationDeps): Promise<WriteBackSummary> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  await checkManifestTarget(deps);
  await assertFrozenAndNoJobs(deps.db);

  const [d1State, githubState] = await Promise.all([
    readD1State(deps.db),
    readGitHubState(deps.github),
  ]);

  const d1ByKey = new Map<string, D1Lifecycle>();
  for (const lifecycle of d1State.lifecycles) {
    d1ByKey.set(lifecyclePairKey(lifecycle.articleId, lifecycle.lifecycleId), lifecycle);
  }

  const matchedGitHubByD1Key = new Map<string, GitHubLifecycle>();
  for (const ghL of githubState.lifecycles) {
    let d1L: D1Lifecycle | undefined;
    if (ghL.lifecycleId !== null) {
      d1L = d1ByKey.get(lifecyclePairKey(ghL.articleId, ghL.lifecycleId));
    } else if (ghL.state === "editing") {
      d1L = d1State.lifecycles.find(
        (candidate) =>
          candidate.articleId === ghL.articleId && candidate.versions[0]?.id === ghL.headOid,
      );
    }

    if (!d1L) {
      throw new MigrationError(
        "GitHubにだけある下書きまたは履歴が見つかりました。GitHubには何も書いていません。",
      );
    }

    const d1Key = lifecyclePairKey(d1L.articleId, d1L.lifecycleId);
    if (matchedGitHubByD1Key.has(d1Key)) {
      throw new MigrationError(
        "GitHubの複数のrefが同じライフサイクルに対応しています。GitHubには何も書いていません。",
      );
    }
    matchedGitHubByD1Key.set(d1Key, ghL);

    if (ghL.lifecycleId !== null) {
      if (ghL.versions.length > d1L.versions.length) {
        throw new MigrationError(
          "GitHubの版のほうがD1より多くなっています。GitHubには何も書いていません。",
        );
      }
      for (let i = 0; i < ghL.versions.length; i += 1) {
        if (!sameVersion(d1L.versions[i]!, ghL.versions[i]!)) {
          throw new MigrationError(
            "GitHubの版とD1の先頭側の版が一致しません。GitHubには何も書いていません。",
          );
        }
      }
    }

    if (ghL.state === "closed") {
      if (d1L.state !== "closed" || d1L.versions.length !== ghL.versions.length) {
        throw new MigrationError(
          "GitHubで閉じられた履歴がD1と一致しません。GitHubには何も書いていません。",
        );
      }
    }
  }

  const byArticle = new Map<string, D1Lifecycle[]>();
  for (const lifecycle of d1State.lifecycles) {
    const list = byArticle.get(lifecycle.articleId);
    if (list) {
      list.push(lifecycle);
    } else {
      byArticle.set(lifecycle.articleId, [lifecycle]);
    }
  }

  const total = d1State.lifecycles.length;
  let done = 0;
  let writtenVersions = 0;
  let updatedLifecycles = 0;
  let unchangedLifecycles = 0;

  for (const lifecycles of byArticle.values()) {
    const oidMap = new Map<string, string>();

    for (const d1L of lifecycles) {
      const ghL = matchedGitHubByD1Key.get(lifecyclePairKey(d1L.articleId, d1L.lifecycleId));
      const matchedCount = ghL && ghL.lifecycleId !== null ? ghL.versions.length : 0;

      if (ghL && ghL.lifecycleId !== null) {
        for (let i = 0; i < matchedCount; i += 1) {
          oidMap.set(d1L.versions[i]!.id, ghL.versions[i]!.id);
        }
      } else if (ghL && d1L.versions[0]) {
        oidMap.set(d1L.versions[0].id, ghL.headOid);
      }

      const unchangedLegacyDraft =
        ghL !== undefined &&
        ghL.lifecycleId === null &&
        d1L.state === "editing" &&
        d1L.versions.length === 1 &&
        sameVersion(d1L.versions[0]!, ghL.versions[0]!);
      const unchangedSynced =
        ghL !== undefined && matchedCount === d1L.versions.length && ghL.state === d1L.state;

      if (unchangedLegacyDraft || unchangedSynced) {
        unchangedLifecycles += 1;
        done += 1;
        deps.onProgress?.(done, total);
        continue;
      }

      let parentOid: string | null = ghL ? ghL.headOid : null;
      for (let i = matchedCount; i < d1L.versions.length; i += 1) {
        const version = d1L.versions[i]!;
        const restoredFrom =
          version.restoredFrom !== null
            ? (oidMap.get(version.restoredFrom) ?? version.restoredFrom)
            : undefined;
        const message = contentCommitMessage(
          {
            subject: `Update ${d1L.articleId}`,
            actor: version.actor,
            ...(restoredFrom !== undefined ? { restoredFrom } : {}),
          },
          d1L.lifecycleId,
        );
        const commitOid = await createCommitWithRetry(
          deps.github,
          {
            parentOid,
            message,
            files: [{ path: d1L.articleId, text: version.text }],
            date: toGitCommitDate(version.createdAt),
          },
          sleep,
          deps.onWait,
        );
        oidMap.set(version.id, commitOid);
        parentOid = commitOid;
        writtenVersions += 1;
      }

      if (parentOid === null) {
        throw new MigrationError("書き戻すコミットの作成結果が空でした。");
      }

      const updates: RefUpdate[] =
        d1L.state === "editing"
          ? [
              {
                name: draftRefName(d1L.articleId),
                beforeOid: ghL ? ghL.headOid : ZERO_OID,
                afterOid: parentOid,
              },
            ]
          : [
              {
                name: historyRefName(d1L.articleId, d1L.lifecycleId),
                beforeOid: ZERO_OID,
                afterOid: parentOid,
              },
            ];

      if (d1L.state === "closed" && ghL && ghL.state === "editing") {
        updates.push({
          name: draftRefName(d1L.articleId),
          beforeOid: ghL.headOid,
          afterOid: ZERO_OID,
        });
      }

      await applyRefUpdates(deps.github, d1L.articleId, updates, {
        sleep,
        beforeSend: () => assertFrozenAndNoJobs(deps.db),
      });

      updatedLifecycles += 1;
      done += 1;
      deps.onProgress?.(done, total);
    }
  }

  return { writtenVersions, updatedLifecycles, unchangedLifecycles };
}
