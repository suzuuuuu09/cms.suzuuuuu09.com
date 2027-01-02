import { createHash } from 'node:crypto'
import { merge3 } from './merge.ts'
import { Disk, GitHub, type Candidate, type Client, type Exchange, type Rng, type Server } from './world.ts'

type Rev = { id: string; parents: string[]; text: string | null }
type Saved = { text: string; head: string; revs: Rev[]; unsent: string[]; attempted: string[]; cursor: number }

const headsOf = (revs: Rev[]) => {
  const parents = new Set(revs.flatMap((r) => r.parents))
  return revs.filter((r) => !parents.has(r.id)).sort((a, b) => (a.id < b.id ? -1 : 1))
}

const ancestors = (revs: Map<string, Rev>, id: string) => {
  const seen = new Set<string>()
  const queue = [id]
  for (let next = queue.pop(); next; next = queue.pop()) {
    if (seen.has(next)) continue
    seen.add(next)
    queue.push(...(revs.get(next)?.parents ?? []))
  }
  return seen
}

const commonBase = (revs: Map<string, Rev>, a: string, b: string): string | null => {
  const left = ancestors(revs, a)
  const shared = [...ancestors(revs, b)].filter((id) => left.has(id)).map((id) => revs.get(id)!)
  const [first, second] = headsOf(shared)
  if (!second || first.text === null || second.text === null) return first.text
  const older = commonBase(revs, first.id, second.id)
  return (older === null ? null : merge3(older, first.text, second.text)) ?? first.text
}

class RevisionServer implements Server {
  revs: Rev[]
  github: GitHub
  constructor(text: string, github: GitHub) {
    this.revs = [{ id: 'root', parents: [], text }]
    this.github = github
  }
  handle(r: any) {
    for (const rev of r.revs ?? []) if (!this.revs.some((known) => known.id === rev.id)) this.revs.push(rev)
    const heads = headsOf(this.revs)
    const sole = heads.length === 1 && heads[0].id === r.head && heads[0].text !== null && !this.github.limited
    if (r.kind === 'publish' && sole) this.github.main = heads[0].text
    if (r.kind === 'delete' && sole) {
      this.github.main = null
      this.revs.push({ id: `del-${r.head}`, parents: [r.head], text: null })
    }
    return { revs: this.revs.slice(r.cursor), cursor: this.revs.length }
  }
  text() {
    return headsOf(this.revs)[0].text
  }
  bytes() {
    return Buffer.byteLength(JSON.stringify(this.revs))
  }
}

class RevisionClient implements Client {
  s: Saved
  disk: Disk
  rng: Rng
  constructor(disk: Disk, rng: Rng, initial: string) {
    this.disk = disk
    this.rng = rng
    this.s = disk.read<Saved>() ?? { text: initial, head: 'root', revs: [{ id: 'root', parents: [], text: initial }], unsent: [], attempted: [], cursor: 1 }
  }
  get(id: string) {
    return this.s.revs.find((r) => r.id === id)!
  }
  get text() {
    return this.s.text
  }
  get gone() {
    return this.get(this.s.head).text === null
  }
  get choice() {
    const other = headsOf(this.s.revs).find((r) => r.id !== this.s.head)
    return other ? { mine: this.s.text, theirs: other.text } : null
  }
  type(text: string) {
    this.s.text = text
  }
  commit() {
    const s = this.s
    const head = this.get(s.head)
    if (s.text === (head.text ?? '')) return
    if (s.unsent.includes(head.id) && !s.attempted.includes(head.id) && head.parents.length === 1) {
      const replacement = { ...head, id: this.rng.id(), text: s.text }
      s.revs[s.revs.indexOf(head)] = replacement
      s.unsent[s.unsent.indexOf(head.id)] = replacement.id
      s.head = replacement.id
      return
    }
    const rev = { id: this.rng.id(), parents: [head.id], text: s.text }
    s.revs.push(rev)
    s.unsent.push(rev.id)
    s.head = rev.id
  }
  persist() {
    this.commit()
    return this.disk.write(this.s)
  }
  *sync(): Exchange {
    this.commit()
    const s = this.s
    const sent = [...s.unsent]
    s.attempted = sent
    this.disk.write(s)
    const reply = yield { kind: 'sync', revs: sent.map((id) => this.get(id)), cursor: s.cursor }
    this.commit()
    for (const rev of reply.revs) if (!s.revs.some((known) => known.id === rev.id)) s.revs.push(rev)
    s.cursor = reply.cursor
    s.unsent = s.unsent.filter((id) => !sent.includes(id))
    this.mergeHeads()
    this.disk.write(s)
  }
  mergeHeads() {
    const s = this.s
    for (;;) {
      const heads = headsOf(s.revs)
      if (heads.length === 1) {
        s.head = heads[0].id
        s.text = heads[0].text ?? ''
        return
      }
      if (!heads.some((h) => h.id === s.head)) {
        const byMe = heads.find((h) => ancestors(new Map(s.revs.map((r) => [r.id, r])), h.id).has(s.head)) ?? heads[0]
        s.head = byMe.id
        s.text = byMe.text ?? ''
      }
      const [a, b] = heads
      const base = commonBase(new Map(s.revs.map((r) => [r.id, r])), a.id, b.id)
      const merged = a.text === null && b.text === null ? null : a.text === null || b.text === null || base === null ? undefined : (merge3(base, a.text, b.text) ?? undefined)
      if (merged === undefined) return
      const id = createHash('sha256').update(JSON.stringify([a.id, b.id, merged])).digest('hex').slice(0, 16)
      s.revs.push({ id, parents: [a.id, b.id], text: merged })
      s.unsent.push(id)
    }
  }
  *publish(): Exchange {
    this.commit()
    if (!this.choice && !this.gone && !this.s.unsent.length) yield { kind: 'publish', head: this.s.head, cursor: this.s.cursor }
  }
  *remove(): Exchange {
    this.commit()
    if (!this.choice && !this.gone && !this.s.unsent.length) yield { kind: 'delete', head: this.s.head, cursor: this.s.cursor }
  }
  choose(text: string | null) {
    this.commit()
    const s = this.s
    const other = headsOf(s.revs).find((r) => r.id !== s.head)
    if (!other) return
    const rev = { id: this.rng.id(), parents: [s.head, other.id], text: text ?? other.text }
    s.revs.push(rev)
    s.unsent.push(rev.id)
    s.head = rev.id
    s.text = rev.text ?? ''
  }
}

export const revisions: Candidate = {
  name: 'C 履歴グラフ',
  server: (text, github) => new RevisionServer(text, github),
  client: (_device, disk, rng, server) => new RevisionClient(disk, rng, (server as RevisionServer).revs[0].text!),
}
