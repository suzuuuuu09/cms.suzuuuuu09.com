import { readFileSync, readdirSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { Miniflare, Response as WorkerResponse } from 'miniflare'
import { FakeGitHub } from './fake-github.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const COMPATIBILITY_DATE = '2026-07-30'

export const SECRETS = {
  GITHUB_TOKEN: 'github-token-that-must-not-leak',
  PASSPHRASE: 'passphrase-that-must-not-leak-0123456789',
  SESSION_SECRET: 'session-secret-that-must-not-leak-012345',
}

const moduleAt = (path: string) => ({ type: 'ESModule' as const, path: `${root}${path}`, contents: stripTypeScriptTypes(readFileSync(`${root}${path}`, 'utf8')) })

/** Runs the real worker in workerd with a real D1 database. Only GitHub is fake. */
export async function startCloud() {
  const github = new FakeGitHub()
  const logs: string[] = []
  const files = ['server', 'shared'].flatMap((folder) => readdirSync(`${root}src/${folder}`).map((name) => `src/${folder}/${name}`))
  const entry = 'src/server/worker.ts'

  const worker = new Miniflare({
    modulesRoot: root,
    modules: [moduleAt(entry), ...files.filter((file) => file !== entry).map(moduleAt)],
    compatibilityDate: COMPATIBILITY_DATE,
    d1Databases: ['DB'],
    bindings: { ...SECRETS, GITHUB_REPOSITORY: 'owner/blog', ARTICLE_DIRECTORY: 'posts' },
    outboundService: async (request: Request) => {
      if (request.url !== 'https://api.github.com/graphql') return new WorkerResponse('unexpected request', { status: 500 })
      const { status, headers, body } = github.respond(request.headers.get('authorization'), await request.text())
      return new WorkerResponse(body, { status, headers })
    },
    handleRuntimeStdio: (stdout: Readable, stderr: Readable) => {
      for (const stream of [stdout, stderr]) stream.on('data', (chunk: unknown) => logs.push(String(chunk)))
    },
  })
  const database = await worker.getD1Database('DB')
  await database.prepare(readFileSync(`${root}schema.sql`, 'utf8').replaceAll(/\s+/g, ' ')).run()
  return { worker, github, logs, database }
}
