import { createHash } from 'node:crypto'

type Commit = { body: string; paths: string[] }
type Variables = { path?: string; input?: { expectedHeadOid: string; message: { body: string }; fileChanges: { additions?: { path: string; contents: string }[]; deletions?: { path: string }[] } } }

const sha = (content: string | Buffer) => createHash('sha1').update(content).digest('hex')

/** Speaks the part of GitHub's GraphQL API that the worker uses, as its public reference describes it. */
export class FakeGitHub {
  readonly files = new Map<string, string>()
  readonly commits: Commit[] = []
  readonly requests: { authorization: string | null; body: string }[] = []
  limited: 'no' | 'primary' | 'secondary' = 'no'
  loseNextCommitResponse = false

  get head() {
    return sha(`commit ${this.commits.length}`)
  }

  respond(authorization: string | null, body: string): { status: number; headers: Record<string, string>; body: string } {
    this.requests.push({ authorization, body })
    const reply = (content: unknown, status = 200, headers: Record<string, string> = {}) => ({ status, headers, body: JSON.stringify(content) })
    if (this.limited === 'primary') {
      const reset = String(Math.floor(Date.now() / 1000) + 1800)
      return reply({ errors: [{ message: 'API rate limit exceeded' }] }, 200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset })
    }
    if (this.limited === 'secondary') return reply({ message: 'You have exceeded a secondary rate limit' }, 403, { 'retry-after': '90' })

    const { query, variables } = JSON.parse(body) as { query: string; variables: Variables }
    if (query.includes('createCommitOnBranch')) return this.#commit(variables.input!, reply)
    return reply({ data: { repository: { ref: { target: this.#history(variables.path!) }, object: this.#object(variables.path!) } } })
  }

  #commit(input: NonNullable<Variables['input']>, reply: (content: unknown, status?: number) => ReturnType<FakeGitHub['respond']>) {
    if (input.expectedHeadOid !== this.head) return reply({ data: { createCommitOnBranch: null }, errors: [{ message: 'branch moved' }] })
    const { additions = [], deletions = [] } = input.fileChanges
    if (deletions.some(({ path }) => !this.files.has(path))) return reply({ data: null, errors: [{ message: 'path does not exist' }] })

    for (const { path, contents } of additions) this.files.set(path, Buffer.from(contents, 'base64').toString())
    for (const { path } of deletions) this.files.delete(path)
    this.commits.unshift({ body: input.message.body, paths: [...additions, ...deletions].map(({ path }) => path) })
    if (this.loseNextCommitResponse) {
      this.loseNextCommitResponse = false
      return reply({ message: 'timeout' }, 502)
    }
    return reply({ data: { createCommitOnBranch: { commit: { oid: this.head } } } })
  }

  #history(path: string) {
    const nodes = this.commits.filter((commit) => commit.paths.includes(path)).map(({ body }) => ({ messageBody: body }))
    return { oid: this.head, history: { nodes: nodes.slice(0, 20) } }
  }

  #object(path: string) {
    const text = this.files.get(path)
    if (text !== undefined) return { oid: sha(`blob ${Buffer.byteLength(text)}\0${text}`), text, isTruncated: false }
    const inside = [...this.files.keys()].filter((file) => file.startsWith(`${path}/`))
    return inside.length ? { entries: inside.map((file) => ({ name: file.slice(path.length + 1) })) } : null
  }
}
