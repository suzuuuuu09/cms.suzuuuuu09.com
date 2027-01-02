import { isArticleId } from '../shared/protocol.ts'
import { MainLimited, type Main } from './articles.ts'

const TIMEOUT_MS = 10_000
const DEFAULT_WAIT_MS = 60_000
const HISTORY = 20
const BASE64_CHUNK = 8_192

export type GitHubConfig = { token: string; repository: string; directory: string; fetch: typeof fetch; now(): number }

type Commit = { oid: string; history?: { nodes: { messageBody: string }[] } }
type Tree = { entries?: { name: string }[] }
type Blob = { oid?: string; text?: string | null; isTruncated?: boolean }
type Reply<T> = { data?: T; errors?: { type?: string; message?: string }[] }

export function createGitHubMain(config: GitHubConfig): Main {
  const [owner, name] = config.repository.split('/')
  const pathOf = (id: string) => `${config.directory}/${id}.md`

  const query = async <T>(text: string, variables: Record<string, unknown>): Promise<T> => {
    const response = await config.fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json', 'user-agent': 'article-sync' },
      body: JSON.stringify({ query: text, variables }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const reply = (await response.json().catch(() => ({}))) as Reply<T>
    if (response.ok && reply.data && !reply.errors?.length) return reply.data
    if (isLimited(response, reply)) throw new MainLimited(waitOf(response, config.now()))
    throw new Error(`GitHub request failed (${response.status})`)
  }

  const readMain = async <T>(path: string, fields: string) => {
    const { repository } = await query<{ repository: { ref: { target: Commit } | null; object: T | null } | null }>(
      `query($owner: String!, $name: String!, $expression: String!, $path: String!) {
        repository(owner: $owner, name: $name) {
          ref(qualifiedName: "refs/heads/main") { target { oid ... on Commit { history(first: ${HISTORY}, path: $path) { nodes { messageBody } } } } }
          object(expression: $expression) { ${fields} }
        }
      }`,
      { owner, name, path, expression: `main:${path}` },
    )
    if (!repository?.ref) throw new Error('main branch was not found')
    const { oid, history } = repository.ref.target
    return { head: oid, landed: (history?.nodes ?? []).map(({ messageBody }) => messageBody.trim()), object: repository.object }
  }

  return {
    async read(id) {
      const { head, landed, object } = await readMain<Blob>(pathOf(id), '... on Blob { oid text isTruncated }')
      if (!object) return { head, landed, file: null }
      if (!object.oid || typeof object.text !== 'string' || object.isTruncated) throw new Error('article cannot be read as text')
      return { head, landed, file: { oid: object.oid, text: object.text } }
    },

    async commit({ id, op, head, text }) {
      const path = pathOf(id)
      const fileChanges = text === null ? { deletions: [{ path }] } : { additions: [{ path, contents: toBase64(text) }] }
      await query('mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }', {
        input: {
          branch: { repositoryNameWithOwner: config.repository, branchName: 'main' },
          message: { headline: `${text === null ? 'Delete' : 'Publish'} ${id}`, body: op },
          expectedHeadOid: head,
          fileChanges,
        },
      })
    },

    async list() {
      const { object } = await readMain<Tree>(config.directory, '... on Tree { entries { name } }')
      return (object?.entries ?? [])
        .filter(({ name }) => name.endsWith('.md'))
        .map(({ name }) => name.slice(0, -'.md'.length))
        .filter(isArticleId)
    },
  }
}

const isLimited = (response: Response, reply: Reply<unknown>) =>
  response.status === 429 ||
  response.headers.has('retry-after') ||
  response.headers.get('x-ratelimit-remaining') === '0' ||
  (reply.errors ?? []).some(({ type, message }) => type === 'RATE_LIMITED' || /rate limit/i.test(message ?? ''))

function waitOf(response: Response, now: number): number {
  const seconds = Number(response.headers.get('retry-after') ?? Number.NaN)
  if (seconds > 0) return seconds * 1000

  const resetsAt = Number(response.headers.get('x-ratelimit-reset') ?? Number.NaN) * 1000
  const exhausted = response.headers.get('x-ratelimit-remaining') === '0'
  return exhausted && resetsAt > now ? resetsAt - now : DEFAULT_WAIT_MS
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (let at = 0; at < bytes.length; at += BASE64_CHUNK) binary += String.fromCharCode(...bytes.subarray(at, at + BASE64_CHUNK))
  return btoa(binary)
}
