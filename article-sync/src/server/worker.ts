import { MAX_TEXT_BYTES, isArticleId, parseSyncRequest } from '../shared/protocol.ts'
import { listArticles, runJob, syncArticle, type Database, type ServerDeps } from './articles.ts'
import { createGitHubMain } from './github.ts'
import { hasSession, isPassphrase, sessionCookie } from './session.ts'

export type Env = {
  DB: Database
  GITHUB_TOKEN: string
  GITHUB_REPOSITORY: string
  ARTICLE_DIRECTORY: string
  PASSPHRASE: string
  SESSION_SECRET: string
}

const MIN_SECRET_LENGTH = 32
const MAX_BODY_BYTES = MAX_TEXT_BYTES * 2

const respond = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } })
const refuse = (status: number, error: string) => respond(status, { error })

async function handle(request: Request, env: Env, context: { waitUntil(work: Promise<unknown>): void }): Promise<Response> {
  if (env.PASSPHRASE.length < MIN_SECRET_LENGTH || env.SESSION_SECRET.length < MIN_SECRET_LENGTH) return refuse(500, 'secrets-too-short')

  const url = new URL(request.url)
  if (request.method === 'POST' && request.headers.get('origin') !== url.origin) return refuse(403, 'wrong-origin')

  if (url.pathname === '/api/login' && request.method === 'POST') {
    const body = (await request.json().catch(() => null)) as { passphrase?: unknown } | null
    if (typeof body?.passphrase !== 'string' || !(await isPassphrase(body.passphrase, env.PASSPHRASE))) return refuse(401, 'login')
    return respond(200, {}, { 'set-cookie': await sessionCookie(env.SESSION_SECRET, Date.now()) })
  }
  if (!(await hasSession(request, env.SESSION_SECRET, Date.now()))) return refuse(401, 'login')

  const deps: ServerDeps = {
    db: env.DB,
    main: createGitHubMain({
      token: env.GITHUB_TOKEN,
      repository: env.GITHUB_REPOSITORY,
      directory: env.ARTICLE_DIRECTORY,
      fetch: (input, init) => fetch(input, init),
      now: Date.now,
    }),
    now: Date.now,
  }
  if (url.pathname === '/api/articles' && request.method === 'GET') return respond(200, await listArticles(deps))

  const id = /^\/api\/articles\/([^/]+)\/sync$/.exec(url.pathname)?.[1]
  if (!id || request.method !== 'POST') return refuse(404, 'not-found')
  if (!isArticleId(id)) return refuse(400, 'bad-article-id')
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return refuse(413, 'too-large')

  const sync = parseSyncRequest(await request.json().catch(() => null))
  if (!sync) return refuse(400, 'bad-request')
  if (sync.action?.kind === 'push' && new TextEncoder().encode(sync.action.text).length > MAX_TEXT_BYTES) return refuse(413, 'too-large')

  const snapshot = await syncArticle(deps, id, sync)
  if (snapshot.job) context.waitUntil(runJob(deps, id))
  return respond(200, snapshot)
}

export default {
  fetch: (request: Request, env: Env, context: { waitUntil(work: Promise<unknown>): void }) =>
    handle(request, env, context).catch(() => refuse(503, 'unavailable')),
}
