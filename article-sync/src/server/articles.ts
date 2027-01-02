import type { Action, ArticleList, JobProblem, Refusal, Snapshot, SyncRequest } from '../shared/protocol.ts'

const LEASE_MS = 30_000
const COMMIT_ATTEMPTS = 3

type Statement = {
  bind(...values: (string | number | null)[]): Statement
  first<T>(): Promise<T | null>
  all<T>(): Promise<{ results: T[] }>
  run(): Promise<{ meta: { changes: number } }>
}
export type Database = { prepare(sql: string): Statement }

export type MainFile = { oid: string; text: string }

/**
 * The main branch. `commit` must fail unless `head` is still the newest commit.
 * `landed` lists the operations found in the recent commits of this article.
 */
export type Main = {
  read(id: string): Promise<{ head: string; file: MainFile | null; landed: string[] }>
  commit(change: { id: string; op: string; head: string; text: string | null }): Promise<void>
  list(): Promise<string[]>
}

export class MainLimited extends Error {
  readonly retryAfterMs: number
  constructor(retryAfterMs: number) {
    super('main is rate limited')
    this.retryAfterMs = retryAfterMs
  }
}

export type ServerDeps = { db: Database; main: Main; now(): number }

type Row = {
  rev: number
  text: string | null
  last_op: string | null
  main_oid: string | null
  foreign_oid: string | null
  foreign_text: string | null
  job_kind: 'publish' | 'delete' | null
  job_problem: JobProblem | null
  refusal: Refusal | null
}

type Job = { op: string; kind: 'publish' | 'delete'; text: string | null; mainOid: string | null }

/**
 * Applies one action of one device, if it was made on the newest revision, and returns the current article.
 * Every accepted action advances the revision, so a repeated or delayed copy is never accepted again.
 */
export async function syncArticle(deps: ServerDeps, id: string, request: SyncRequest): Promise<Snapshot> {
  let row = await loadRow(deps, id, request.device)
  if (!row) {
    await importFromMain(deps, id)
    row = await loadRow(deps, id, request.device)
  }
  if (request.action) {
    await apply(deps.db, id, request.device, request.action)
    row = await loadRow(deps, id, request.device)
  }
  if (!row) throw new Error('article row is missing')

  return {
    rev: row.rev,
    text: row.text,
    lastOp: row.last_op,
    live: row.main_oid !== null,
    job: row.job_kind && { kind: row.job_kind, problem: row.job_problem },
    foreign: row.foreign_oid !== null && row.foreign_text !== null ? { oid: row.foreign_oid, text: row.foreign_text } : null,
    refusal: row.refusal,
  }
}

const loadRow = (deps: ServerDeps, id: string, device: string) =>
  deps.db
    .prepare(
      `SELECT rev, text, json_extract(last_ops, '$."' || ? || '"') AS last_op, main_oid, foreign_oid, foreign_text, job_kind, job_problem, refusal
       FROM articles WHERE id = ?`,
    )
    .bind(device, id)
    .first<Row>()

async function importFromMain({ db, main }: ServerDeps, id: string) {
  const { file } = await main.read(id)
  await db
    .prepare('INSERT INTO articles (id, rev, text, main_oid) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING')
    .bind(id, file ? 1 : 0, file?.text ?? null, file?.oid ?? null)
    .run()
}

function apply(db: Database, id: string, device: string, action: Action) {
  const rememberOp = `last_ops = json_set(last_ops, '$."' || ? || '"', ?)`
  switch (action.kind) {
    case 'push':
      return db
        .prepare(
          `UPDATE articles SET rev = rev + 1, text = ?, ${rememberOp},
             main_oid = COALESCE(?, main_oid),
             foreign_oid = CASE WHEN ? IS NULL THEN foreign_oid END,
             foreign_text = CASE WHEN ? IS NULL THEN foreign_text END,
             refusal = CASE WHEN ? IS NULL THEN refusal END
           WHERE id = ? AND rev = ? AND (? IS NULL OR foreign_oid = ?)`,
        )
        .bind(action.text, device, action.op, action.settle, action.settle, action.settle, action.settle, id, action.rev, action.settle, action.settle)
        .run()
    case 'publish':
      return db
        .prepare(
          `UPDATE articles SET rev = rev + 1, ${rememberOp}, job_op = ?, job_kind = 'publish', job_text = text, job_retry_at = 0, refusal = NULL
           WHERE id = ? AND rev = ? AND text IS NOT NULL AND job_op IS NULL AND foreign_oid IS NULL`,
        )
        .bind(device, action.op, action.op, id, action.rev)
        .run()
    case 'delete':
      return db
        .prepare(
          `UPDATE articles SET rev = rev + 1, text = NULL, ${rememberOp}, job_op = ?, job_kind = 'delete', job_text = NULL, job_retry_at = 0, refusal = NULL
           WHERE id = ? AND rev = ? AND text IS NOT NULL AND job_op IS NULL AND foreign_oid IS NULL`,
        )
        .bind(device, action.op, action.op, id, action.rev)
        .run()
    default: {
      const unexpected: never = action
      return unexpected
    }
  }
}

/** Carries an accepted publish or delete to main. Safe to run again after stopping at any point, and to run twice at once. */
export async function runJob(deps: ServerDeps, id: string): Promise<void> {
  const op = await leaseJob(deps, id)
  if (op === null) return

  try {
    for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt++) {
      if (await advanceJob(deps, id, op)) return
    }
    await postponeJob(deps, id, op, LEASE_MS, 'unreachable')
  } catch (error) {
    if (error instanceof MainLimited) await postponeJob(deps, id, op, error.retryAfterMs, 'limited')
    else await postponeJob(deps, id, op, LEASE_MS, 'unreachable')
  }
}

async function leaseJob({ db, now }: ServerDeps, id: string): Promise<string | null> {
  const due = await db
    .prepare('SELECT job_op, job_retry_at FROM articles WHERE id = ? AND job_op IS NOT NULL AND job_retry_at <= ?')
    .bind(id, now())
    .first<{ job_op: string; job_retry_at: number }>()
  if (!due) return null

  const leased = await db
    .prepare('UPDATE articles SET job_retry_at = ? WHERE id = ? AND job_op = ? AND job_retry_at = ?')
    .bind(now() + LEASE_MS, id, due.job_op, due.job_retry_at)
    .run()
  return leased.meta.changes === 1 ? due.job_op : null
}

async function postponeJob({ db, now }: ServerDeps, id: string, op: string, ms: number, problem: JobProblem) {
  await db
    .prepare('UPDATE articles SET job_retry_at = ?, job_problem = ? WHERE id = ? AND job_op = ?')
    .bind(now() + ms, problem, id, op)
    .run()
}

/**
 * Returns true once the job needs no more work. Main is read before the job on purpose:
 * if another run finishes this job in between, main has moved past `head` and the commit fails.
 */
async function advanceJob({ db, main }: ServerDeps, id: string, op: string): Promise<boolean> {
  const { head, file, landed } = await main.read(id)
  const job = await db
    .prepare('SELECT job_op AS op, job_kind AS kind, job_text AS text, main_oid AS mainOid FROM articles WHERE id = ? AND job_op = ?')
    .bind(id, op)
    .first<Job>()
  if (!job) return true

  const reached = (file?.text ?? null) === job.text
  if (reached) {
    await finishJob(db, id, op, file)
    return true
  }
  if (landed.includes(op) || (file?.oid ?? null) !== job.mainOid) {
    await refuseJob(db, id, op, file)
    return true
  }

  try {
    await main.commit({ id, op, head, text: job.text })
  } catch (error) {
    if (error instanceof MainLimited) throw error
  }
  return false
}

const FINISHED = 'job_op = NULL, job_kind = NULL, job_text = NULL, job_problem = NULL'

const finishJob = (db: Database, id: string, op: string, file: MainFile | null) =>
  db
    .prepare(`UPDATE articles SET main_oid = ?, ${FINISHED} WHERE id = ? AND job_op = ?`)
    .bind(file?.oid ?? null, id, op)
    .run()

/** Main was changed by someone else, so neither side may overwrite the other without the user. */
async function refuseJob(db: Database, id: string, op: string, file: MainFile | null) {
  if (!file) {
    return db
      .prepare(`UPDATE articles SET main_oid = NULL, refusal = 'deleted-on-main', ${FINISHED} WHERE id = ? AND job_op = ?`)
      .bind(id, op)
      .run()
  }

  return db
    .prepare(
      `UPDATE articles SET
         rev = CASE WHEN text IS NULL THEN rev + 1 ELSE rev END,
         main_oid = CASE WHEN text IS NULL THEN ? ELSE main_oid END,
         foreign_oid = CASE WHEN text IS NULL THEN NULL ELSE ? END,
         foreign_text = CASE WHEN text IS NULL THEN NULL ELSE ? END,
         text = COALESCE(text, ?), refusal = 'changed-on-main', ${FINISHED}
       WHERE id = ? AND job_op = ?`,
    )
    .bind(file.oid, file.oid, file.text, file.text, id, op)
    .run()
}

export async function listArticles({ db, main }: ServerDeps): Promise<ArticleList> {
  const rows = (await db.prepare('SELECT id, text IS NOT NULL AS present FROM articles').all<{ id: string; present: number }>()).results
  const known = new Map(rows.map((row) => [row.id, row.present === 1]))
  const inMain = await main.list().catch(() => null)

  const ids = [...known].filter(([, present]) => present).map(([id]) => id)
  ids.push(...(inMain ?? []).filter((id) => !known.has(id)))
  return { ids: ids.sort(), mainUnavailable: inMain === null }
}
