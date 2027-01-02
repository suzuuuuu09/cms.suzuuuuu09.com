import { merge3 } from './merge.ts'
import { Disk, GitHub, type Candidate, type Client, type Exchange, type Rng, type Server } from './world.ts'

type Version = { rev: number; text: string; deleted: boolean }
type Saved = { text: string; base: Version; lastOp?: string; ancestor: string | null; sending: { op: string; rev: number; text: string } | null; theirs: Version | null }

class SnapshotServer implements Server {
  row: Version
  lastOp: Record<string, string> = {}
  github: GitHub
  constructor(text: string, github: GitHub) {
    this.row = { rev: 1, text, deleted: false }
    this.github = github
  }
  handle(r: any) {
    if (r.kind === 'push' && r.rev === this.row.rev) {
      this.row = { rev: r.rev + 1, text: r.text, deleted: false }
      this.lastOp[r.device] = r.op
    }
    if (r.kind === 'publish' && r.rev === this.row.rev && !this.row.deleted && !this.github.limited) this.github.main = this.row.text
    if (r.kind === 'delete' && r.rev === this.row.rev && !this.row.deleted && !this.github.limited) {
      this.github.main = null
      this.row = { rev: r.rev + 1, text: '', deleted: true }
    }
    return { ...this.row, lastOp: this.lastOp[r.device] }
  }
  text() {
    return this.row.deleted ? null : this.row.text
  }
  bytes() {
    return Buffer.byteLength(JSON.stringify([this.row, this.lastOp]))
  }
}

class SnapshotClient implements Client {
  s: Saved
  device: string
  disk: Disk
  rng: Rng
  constructor(device: string, disk: Disk, rng: Rng, initial: string) {
    this.device = device
    this.disk = disk
    this.rng = rng
    this.s = disk.read<Saved>() ?? { text: initial, base: { rev: 1, text: initial, deleted: false }, ancestor: null, sending: null, theirs: null }
    this.s.ancestor ??= this.s.text
  }
  get text() {
    return this.s.text
  }
  get gone() {
    return this.s.base.deleted && this.s.text === ''
  }
  get choice() {
    const { theirs, text } = this.s
    return theirs && { mine: text, theirs: theirs.deleted ? null : theirs.text }
  }
  type(text: string) {
    this.s.text = text
  }
  persist() {
    return this.disk.write(this.s)
  }
  *sync(): Exchange {
    const s = this.s
    if (!s.sending && !s.theirs && s.text !== s.base.text) s.sending = { op: this.rng.id(), rev: s.base.rev, text: s.text }
    this.persist()

    const sending = s.sending
    const reply = yield sending ? { kind: 'push', device: this.device, ...sending } : { kind: 'pull', device: this.device }

    if (sending && reply.lastOp === sending.op) s.base = { rev: sending.rev + 1, text: sending.text, deleted: false }
    else if (s.ancestor !== null && reply.lastOp !== s.lastOp) s.base = { ...s.base, text: s.ancestor }
    s.ancestor = null
    s.lastOp = reply.lastOp
    s.sending = null
    this.integrate({ rev: reply.rev, text: reply.text, deleted: reply.deleted })
    this.persist()
  }
  integrate(remote: Version) {
    const s = this.s
    if (remote.rev <= s.base.rev) return

    const clean = s.text === s.base.text
    const merged = clean ? remote.text : remote.deleted ? null : merge3(s.base.text, s.text, remote.text)
    if (merged === null) {
      s.theirs = remote
      return
    }
    s.text = merged
    s.base = remote
    s.theirs = null
  }
  *publish(): Exchange {
    if (this.s.theirs || this.s.text !== this.s.base.text) return
    yield { kind: 'publish', device: this.device, rev: this.s.base.rev }
  }
  *remove(): Exchange {
    if (this.s.theirs || this.s.text !== this.s.base.text) return
    yield { kind: 'delete', device: this.device, rev: this.s.base.rev }
  }
  choose(text: string | null) {
    const s = this.s
    if (!s.theirs) return
    s.base = s.theirs
    s.text = text ?? s.theirs.text
    s.theirs = null
  }
}

export const snapshot: Candidate = {
  name: 'A 最新版+照合',
  server: (text, github) => new SnapshotServer(text, github),
  client: (device, disk, rng, server) => new SnapshotClient(device, disk, rng, (server as SnapshotServer).row.text),
}
