import * as Y from 'yjs'
import { Disk, GitHub, type Candidate, type Client, type Exchange, type Rng, type Server } from './world.ts'

type Saved = { update: Uint8Array; epoch: number; deleted: boolean; syncedText: string; theirs: { epoch: number; deleted: boolean; update: Uint8Array } | null }

const load = (update: Uint8Array, clientID: number) => {
  const doc = new Y.Doc()
  doc.clientID = clientID
  Y.applyUpdate(doc, update)
  return doc
}
const read = (doc: Y.Doc) => doc.getText('body').toString()
const fresh = (text: string, clientID: number) => {
  const doc = new Y.Doc()
  doc.clientID = clientID
  doc.getText('body').insert(0, text)
  return doc
}

class CrdtServer implements Server {
  doc: Y.Doc
  epoch = 1
  deleted = false
  github: GitHub
  constructor(text: string, github: GitHub) {
    this.doc = fresh(text, 1)
    this.github = github
  }
  handle(r: any) {
    const current = r.epoch === this.epoch
    if (r.kind === 'restore' && current) {
      this.doc = load(r.update, 2)
      this.epoch++
      this.deleted = false
    }
    if (r.kind === 'sync' && current && !this.deleted) Y.applyUpdate(this.doc, r.update)
    const seen = current && r.text === read(this.doc) && !this.deleted && !this.github.limited
    if (r.kind === 'publish' && seen) this.github.main = r.text
    if (r.kind === 'delete' && seen) {
      this.github.main = null
      this.deleted = true
      this.epoch++
    }
    return { epoch: this.epoch, deleted: this.deleted, update: Y.encodeStateAsUpdate(this.doc) }
  }
  text() {
    return this.deleted ? null : read(this.doc)
  }
  bytes() {
    return Y.encodeStateAsUpdate(this.doc).length
  }
}

class CrdtClient implements Client {
  doc: Y.Doc
  s: Saved
  disk: Disk
  rng: Rng
  constructor(disk: Disk, rng: Rng, initial: Uint8Array) {
    this.disk = disk
    this.rng = rng
    const saved = disk.read<Saved>()
    this.doc = load(saved?.update ?? initial, rng.int(2 ** 31) + 10)
    this.s = saved ?? { update: initial, epoch: 1, deleted: false, syncedText: read(this.doc), theirs: null }
  }
  get text() {
    return this.s.deleted ? '' : read(this.doc)
  }
  get gone() {
    return this.s.deleted
  }
  get choice() {
    const { theirs } = this.s
    return theirs && { mine: this.text, theirs: theirs.deleted ? null : read(load(theirs.update, 3)) }
  }
  type(next: string) {
    const old = this.text
    let start = 0
    while (start < old.length && start < next.length && old[start] === next[start]) start++
    let end = 0
    while (end < old.length - start && end < next.length - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++
    const body = this.doc.getText('body')
    this.doc.transact(() => {
      body.delete(start, old.length - start - end)
      body.insert(start, next.slice(start, next.length - end))
    })
  }
  persist() {
    this.s.update = Y.encodeStateAsUpdate(this.doc)
    return this.disk.write(this.s)
  }
  *sync(): Exchange {
    this.persist()
    const reply = yield { kind: 'sync', epoch: this.s.epoch, update: Y.encodeStateAsUpdate(this.doc) }
    if (reply.epoch === this.s.epoch) {
      if (!this.s.deleted) {
        Y.applyUpdate(this.doc, reply.update)
        this.s.syncedText = read(load(reply.update, 3))
      }
    } else if (this.s.deleted || this.text === this.s.syncedText) this.adopt(reply)
    else this.s.theirs = reply
    this.persist()
  }
  adopt(remote: { epoch: number; deleted: boolean; update: Uint8Array }) {
    this.doc = load(remote.update, this.rng.int(2 ** 31) + 10)
    this.s = { ...this.s, epoch: remote.epoch, deleted: remote.deleted, syncedText: read(this.doc), theirs: null }
  }
  *publish(): Exchange {
    if (!this.s.theirs && !this.s.deleted) yield { kind: 'publish', epoch: this.s.epoch, text: this.text }
  }
  *remove(): Exchange {
    if (!this.s.theirs && !this.s.deleted) yield { kind: 'delete', epoch: this.s.epoch, text: this.text }
  }
  choose(text: string | null) {
    const { theirs } = this.s
    if (!theirs) return
    if (text === null) return this.adopt(theirs)
    if (theirs.deleted) {
      this.restoring = { kind: 'restore', epoch: theirs.epoch, update: Y.encodeStateAsUpdate(fresh(text, this.rng.int(2 ** 31) + 10)) }
      return
    }
    this.adopt(theirs)
    this.type(text)
  }
  restoring: any = null
}

class RestoringCrdtClient extends CrdtClient {
  *sync(): Exchange {
    if (this.restoring) {
      const request = this.restoring
      this.restoring = null
      const reply = yield request
      if (reply.epoch === request.epoch + 1 && !reply.deleted) {
        const typedSince = this.text
        this.s.theirs = null
        this.adopt(reply)
        this.type(typedSince)
      }
      this.persist()
      return
    }
    yield* super.sync()
  }
}

export const crdt: Candidate = {
  name: 'B CRDT(Yjs)',
  server: (text, github) => new CrdtServer(text, github),
  client: (_device, disk, rng, server) => new RestoringCrdtClient(disk, rng, Y.encodeStateAsUpdate((server as CrdtServer).doc)),
}
