import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { MAX_TEXT_BYTES, type Action, type ArticleList, type Snapshot } from '../src/shared/protocol.ts'
import { SECRETS, startCloud } from './cloud.ts'

const ORIGIN = 'https://editor.example'
const DRAFT = '---\ntitle: 秘密の下書き\nx-unknown:   [1,  2]\n---\n\n公開していない本文\r\n'

let cloud: Awaited<ReturnType<typeof startCloud>>
let cookie = ''
let article = ''
let count = 0
const responses: string[] = []

const call = async (path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) => {
  const response = await cloud.worker.dispatchFetch(`${ORIGIN}${path}`, {
    method: init.body === undefined ? 'GET' : 'POST',
    headers: { cookie, origin: ORIGIN, 'content-type': 'application/json', ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  responses.push(text)
  return { status: response.status, headers: response.headers, body: JSON.parse(text) as unknown }
}

const sync = async (action: Action | null, device = 'pc', id = article) => {
  const { status, body } = await call(`/api/articles/${id}/sync`, { body: { device, action } })
  assert.equal(status, 200)
  return body as Snapshot
}
const push = (rev: number, text: string) => sync({ kind: 'push', op: `push${count++}`, rev, text, settle: null })
const order = (kind: 'publish' | 'delete', rev: number) => sync({ kind, op: `order${count++}`, rev })

const until = async (done: (snapshot: Snapshot) => boolean) => {
  for (let i = 0; i < 100; i++) {
    const snapshot = await sync(null)
    if (done(snapshot)) return snapshot
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('the expected state was not reached')
}
const retryNow = () => cloud.database.prepare('UPDATE articles SET job_retry_at = 0').run()

before(async () => {
  cloud = await startCloud()
  const { headers, status } = await call('/api/login', { body: { passphrase: SECRETS.PASSPHRASE } })
  assert.equal(status, 200)
  const header = headers.get('set-cookie') ?? ''
  assert.match(header, /^__Host-session=.+; Path=\/; .*HttpOnly; Secure; SameSite=Strict$/)
  cookie = header.split(';')[0]!
})
after(() => cloud.worker.dispose())
beforeEach(() => {
  article = `post-${count++}`
  cloud.github.limited = 'no'
})

test('requests without a valid session are refused', async () => {
  const expires = cookie.split(/[=.]/)[1]!
  const forged = [`__Host-session=${Number(expires) + 1}.${cookie.split('.')[1]}`, '__Host-session=1.00', '__Host-session=', '']
  for (const bad of forged) assert.equal((await call(`/api/articles/${article}/sync`, { body: { device: 'pc', action: null }, headers: { cookie: bad } })).status, 401)
  assert.equal((await call('/api/login', { body: { passphrase: 'wrong' } })).status, 401)
})

test('requests from another site are refused', async () => {
  const { status } = await call(`/api/articles/${article}/sync`, { body: { device: 'pc', action: null }, headers: { origin: 'https://evil.example' } })
  assert.equal(status, 403)
})

test('malformed requests are refused before they reach the database', async () => {
  const path = `/api/articles/${article}/sync`
  for (const body of [null, {}, { device: `x"'`, action: null }, { device: 'pc', action: { kind: 'push', op: 'a', rev: -1, text: '', settle: null } }, { device: 'pc', action: { kind: 'erase', op: 'a', rev: 0 } }]) {
    assert.equal((await call(path, { body })).status, 400)
  }
  assert.equal((await call('/api/articles/..%2Fsecret/sync', { body: { device: 'pc', action: null } })).status, 400)
  const tooLong = { kind: 'push', op: 'a', rev: 0, text: 'a'.repeat(MAX_TEXT_BYTES + 1), settle: null }
  assert.equal((await call(path, { body: { device: 'pc', action: tooLong } })).status, 413)
})

test('a draft is stored byte for byte, and reaches GitHub only after an order to publish', async () => {
  const saved = await push(0, DRAFT)
  assert.equal(saved.text, DRAFT)
  assert.ok(!cloud.github.requests.some(({ body }) => body.includes(Buffer.from(DRAFT).toString('base64'))))

  await order('publish', saved.rev)
  const done = await until(({ job }) => job === null)
  assert.equal(done.live, true)
  assert.equal(cloud.github.files.get(`posts/${article}.md`), DRAFT)
})

test('the largest allowed article can be saved and published', async () => {
  const text = 'あ'.repeat(MAX_TEXT_BYTES / 3)
  const { rev } = await push(0, text)
  await order('publish', rev)
  await until(({ job }) => job === null)
  assert.equal(cloud.github.files.get(`posts/${article}.md`), text)
})

test('a commit whose response was lost is not repeated', async () => {
  const { rev } = await push(0, 'a')
  const commits = cloud.github.commits.length
  cloud.github.loseNextCommitResponse = true
  await order('publish', rev)
  await until(({ job }) => job === null)
  assert.equal(cloud.github.commits.length, commits + 1)
})

test('a publish during a rate limit waits as long as GitHub asks, then finishes', async () => {
  for (const [limit, seconds] of [['primary', 1800], ['secondary', 90]] as const) {
    article = `post-${count++}`
    const { rev } = await push(0, limit)
    cloud.github.limited = limit
    await order('publish', rev)
    await until(({ job }) => job?.problem === 'limited')

    const row = await cloud.database.prepare('SELECT job_retry_at FROM articles WHERE id = ?').bind(article).first<{ job_retry_at: number }>()
    const wait = (row!.job_retry_at - Date.now()) / 1000
    assert.ok(Math.abs(wait - seconds) < 10, `${limit}: waits ${wait}s`)

    cloud.github.limited = 'no'
    await retryNow()
    assert.equal((await until(({ job }) => job === null)).live, true)
  }
})

test('deleting removes the article from GitHub, and an old edit does not bring it back', async () => {
  const { rev } = await push(0, 'a')
  const published = await order('publish', rev)
  await until(({ job }) => job === null)
  await order('delete', published.rev)
  const late = await push(published.rev, 'b')
  assert.equal(late.text, null)
  assert.equal((await until(({ job }) => job === null)).live, false)
  assert.equal(cloud.github.files.has(`posts/${article}.md`), false)
})

test('an article that exists only on GitHub is opened from there, and is listed', async () => {
  cloud.github.files.set(`posts/${article}.md`, '既存の記事')
  const list = (await call('/api/articles')).body as ArticleList
  assert.ok(list.ids.includes(article))
  const snapshot = await sync(null)
  assert.equal(snapshot.text, '既存の記事')
  assert.equal(snapshot.live, true)
})

test('drafts and secrets appear in no log, no error, and no public place', async () => {
  const marker = 'まだ公開しない文字列'
  const { rev } = await push(0, marker)
  cloud.github.limited = 'secondary'
  await order('publish', rev)
  await until(({ job }) => job?.problem === 'limited')
  const failed = await call('/api/articles/never-seen/sync', { body: { device: 'pc', action: null } })
  assert.equal(failed.status, 503)
  assert.deepEqual(failed.body, { error: 'unavailable' })
  assert.equal(failed.headers.get('cache-control'), 'no-store')

  const secrets = Object.values(SECRETS)
  for (const secret of [...secrets, marker, '公開していない本文']) assert.ok(!cloud.logs.join('').includes(secret))
  for (const secret of secrets) assert.ok(!responses.join('').includes(secret))
  assert.ok(cloud.github.requests.every(({ body, authorization }) => authorization === `Bearer ${SECRETS.GITHUB_TOKEN}` && !secrets.some((secret) => body.includes(secret))))
  assert.ok(!cloud.github.requests.some(({ body }) => body.includes(Buffer.from(marker).toString('base64'))))
  assert.equal((await call(`/api/articles/${article}/sync`, { body: { device: 'pc', action: null }, headers: { cookie: '' } })).status, 401)
})
