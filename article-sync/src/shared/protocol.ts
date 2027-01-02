export type Action =
  | { kind: 'push'; op: string; rev: number; text: string; settle: string | null }
  | { kind: 'publish' | 'delete'; op: string; rev: number }

export type SyncRequest = { device: string; action: Action | null }

export type JobProblem = 'limited' | 'unreachable'

/** Why the last accepted publish or delete was dropped: someone had touched the file on GitHub. */
export type Refusal = 'deleted-on-main' | 'changed-on-main'

export type Snapshot = {
  rev: number
  text: string | null
  lastOp: string | null
  live: boolean
  job: { kind: 'publish' | 'delete'; problem: JobProblem | null } | null
  foreign: { oid: string; text: string } | null
  refusal: Refusal | null
}

export type ArticleList = { ids: string[]; mainUnavailable: boolean }

export const MAX_TEXT_BYTES = 600_000

const TOKEN = /^[\w-]{1,100}$/
const ARTICLE_ID = /^[a-z0-9][a-z0-9-]{0,99}$/

export const isArticleId = (value: string) => ARTICLE_ID.test(value)

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isToken = (value: unknown): value is string => typeof value === 'string' && TOKEN.test(value)

export function parseSyncRequest(value: unknown): SyncRequest | null {
  if (!isRecord(value) || !isToken(value.device)) return null
  if (value.action === null) return { device: value.device, action: null }

  const action = parseAction(value.action)
  return action && { device: value.device, action }
}

function parseAction(value: unknown): Action | null {
  if (!isRecord(value)) return null
  const { kind, op, rev, text, settle } = value
  if (!isToken(op) || typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 0) return null

  if (kind === 'publish' || kind === 'delete') return { kind, op, rev }
  if (kind !== 'push' || typeof text !== 'string') return null
  if (settle !== null && !isToken(settle)) return null
  return { kind, op, rev, text, settle }
}
