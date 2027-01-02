import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { SavedArticle } from '../src/client/state.ts'
import { TransportError, type EditorDeps, type Locks, type Storage } from '../src/client/editor.ts'
import type { SyncRequest } from '../src/shared/protocol.ts'
import { MainLimited, runJob, syncArticle, type Database, type Main, type MainFile } from '../src/server/articles.ts'

export const ID = 'my-post'
const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const never = new Promise<never>(() => {})

export type Rng = { int(n: number): number; chance(p: number): boolean; pick<T>(items: readonly T[]): T }

export function createRng(seed: number): Rng {
  let s = Math.imul(seed, 2654435761) >>> 0
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  return { int, chance: (p) => next() < p, pick: (items) => items[int(items.length)]! }
}

export class Clock {
  now = 1_000_000
  #sequence = 0
  #timers: { at: number; order: number; run: () => void }[] = []

  after(ms: number, run: () => void): () => void {
    const timer = { at: this.now + ms, order: this.#sequence++, run }
    let index = this.#timers.length
    while (index > 0 && this.#timers[index - 1]!.at > timer.at) index--
    this.#timers.splice(index, 0, timer)
    return () => {
      const found = this.#timers.indexOf(timer)
      if (found >= 0) this.#timers.splice(found, 1)
    }
  }

  sleep = (ms: number) => new Promise<void>((resolve) => void this.after(ms, resolve))

  async advance(ms: number) {
    const until = this.now + ms
    await settle()
    for (let next = this.#timers[0]; next && next.at <= until; next = this.#timers[0]) {
      this.#timers.shift()
      this.now = next.at
      next.run()
      await settle()
    }
    this.now = until
  }
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

export type Commit = { by: 'worker' | 'outsider'; op: string | null; text: string | null }

export class FakeMain {
  head = 0
  file: MainFile | null = null
  history: Commit[] = []
  limitedUntil = 0
  onCommit: (commit: Commit) => void = () => {}

  write(commit: Commit, toArticle = true) {
    this.head++
    if (!toArticle) return
    this.file = commit.text === null ? null : { oid: createHash('sha1').update(commit.text).digest('hex'), text: commit.text }
    this.history.unshift(commit)
    this.onCommit(commit)
  }
}

export type Row = { rev: number; text: string | null; main_oid: string | null; job_op: string | null; job_kind: string | null; job_text: string | null; foreign_oid: string | null }

/** One server process handling one request. It may die between any two steps. */
type Process = { dead: boolean; background: boolean; died: PromiseWithResolvers<never> }

export class Server {
  chaos = true
  readonly main = new FakeMain()
  readonly #sqlite = new DatabaseSync(':memory:')
  readonly #statements = new Map<string, StatementSync>()
  readonly #rng: Rng
  readonly #clock: Clock
  onChange: (before: Row | null, after: Row | null) => void = () => {}
  note: (what: string) => void = () => {}

  constructor(rng: Rng, clock: Clock) {
    this.#rng = rng
    this.#clock = clock
    this.#sqlite.exec(SCHEMA)
  }

  #prepared(sql: string): StatementSync {
    const known = this.#statements.get(sql) ?? this.#sqlite.prepare(sql)
    this.#statements.set(sql, known)
    return known
  }

  row(): Row | null {
    return (this.#prepared('SELECT rev, text, main_oid, job_op, job_kind, job_text, foreign_oid FROM articles').get() as Row | undefined) ?? null
  }

  close() {
    this.#sqlite.close()
  }

  async handle(request: SyncRequest) {
    const process: Process = { dead: false, background: false, died: Promise.withResolvers<never>() }
    process.died.promise.catch(() => {})
    const deps = { db: this.#database(process), main: this.#mainFor(process), now: () => this.#clock.now }
    const snapshot = await Promise.race([syncArticle(deps, ID, request), process.died.promise])
    process.background = true
    if (snapshot.job) void runJob(deps, ID).catch((error: unknown) => this.note(`job crashed: ${String(error)}`))
    return structuredClone(snapshot)
  }

  async #step<T>(process: Process, latency: number, run: () => T): Promise<T> {
    const stalls = process.background && this.chaos && this.#rng.chance(0.05)
    if (stalls) this.note('server process stalled')
    await this.#clock.sleep(1 + this.#rng.int(stalls ? 150_000 : latency))
    this.#maybeDie(process)
    if (process.dead) return never
    const result = run()
    this.#maybeDie(process)
    return process.dead ? never : result
  }

  #maybeDie(process: Process) {
    if (process.dead || !this.chaos || !this.#rng.chance(0.006)) return
    process.dead = true
    process.died.reject(new Error('server died'))
    this.note('server process died')
  }

  #database(process: Process): Database {
    const statement = (sql: string, values: (string | number | null)[] = []): ReturnType<Database['prepare']> => ({
      bind: (...next) => statement(sql, next),
      first: <T>() => this.#step(process, 20, () => (this.#prepared(sql).get(...values) as T | undefined) ?? null),
      all: <T>() => this.#step(process, 20, () => ({ results: this.#prepared(sql).all(...values) as T[] })),
      run: () =>
        this.#step(process, 20, () => {
          const before = this.row()
          const { changes } = this.#prepared(sql).run(...values)
          if (changes) this.onChange(before, this.row())
          return { meta: { changes: Number(changes) } }
        }),
    })
    return { prepare: (sql) => statement(sql) }
  }

  #mainFor(process: Process): Main {
    const { main } = this
    const checkLimit = () => {
      if (main.limitedUntil > this.#clock.now) {
        this.note('GitHub refused: rate limited')
        throw new MainLimited(Math.min(60_000, main.limitedUntil - this.#clock.now))
      }
    }
    return {
      list: async () => [],
      read: () =>
        this.#step(process, 400, () => {
          checkLimit()
          if (this.chaos && this.#rng.chance(0.1)) throw new Error('unreachable')
          return { head: String(main.head), file: main.file, landed: main.history.slice(0, 20).flatMap(({ op }) => op ?? []) }
        }),
      commit: async ({ op, head, text }) => {
        const write = () => {
          if (head !== String(main.head)) return false
          main.write({ by: 'worker', op, text })
          return true
        }
        const fate = this.chaos ? this.#rng.int(100) : 99
        await this.#step(process, 400, checkLimit)
        if (fate < 8) {
          this.note('GitHub commit: request lost')
          throw new Error('unreachable')
        }
        if (fate < 18) {
          this.note('GitHub commit: delayed past the timeout')
          this.#clock.after(this.#rng.int(200_000), () => {
            if (write()) this.note('GitHub commit: delayed commit landed')
          })
          throw new Error('unreachable')
        }
        const wrote = write()
        if (wrote && fate < 30) {
          this.note('GitHub commit: done, then the server died')
          process.dead = true
          return never
        }
        if (wrote && fate < 42) {
          this.note('GitHub commit: done, but the response was lost')
          throw new Error('unreachable')
        }
        if (!wrote) throw new Error('head moved')
      },
    }
  }
}

export class Device {
  readonly name: string
  readonly disk = new Map<string, SavedArticle>()
  readonly tabs: Tab[] = []
  readonly #locks = new Map<string, Tab>()
  readonly #waiting: { name: string; tab: Tab; grant: () => void }[] = []
  online = true
  login = true
  lastFullAt = Number.NEGATIVE_INFINITY
  #full = false
  readonly #clock: Clock

  constructor(name: string, clock: Clock) {
    this.name = name
    this.#clock = clock
  }

  get full() {
    return this.#full
  }

  set full(value: boolean) {
    this.#full = value
    this.lastFullAt = this.#clock.now
  }

  wasFullSince(time: number) {
    return this.#full || this.lastFullAt >= time
  }

  release(tab: Tab, name?: string) {
    for (const [held, owner] of this.#locks) if (owner === tab && (!name || held === name)) this.#locks.delete(held)
    for (let i = 0; i < this.#waiting.length; i++) {
      const waiter = this.#waiting[i]!
      const gone = !waiter.tab.alive
      if (!gone && this.#locks.has(waiter.name)) continue
      this.#waiting.splice(i--, 1)
      if (gone) continue
      this.#locks.set(waiter.name, waiter.tab)
      waiter.grant()
    }
  }

  locksFor(tab: Tab): Locks {
    return {
      request: async (name, options, held) => {
        if (this.#locks.has(name)) {
          if (options.ifAvailable) return held(null)
          const granted = Promise.withResolvers<void>()
          const waiter = { name, tab, grant: () => granted.resolve() }
          this.#waiting.push(waiter)
          options.signal?.addEventListener('abort', () => {
            const index = this.#waiting.indexOf(waiter)
            if (index < 0) return
            this.#waiting.splice(index, 1)
            granted.reject(new Error('aborted'))
          })
          await granted.promise
        } else this.#locks.set(name, tab)
        try {
          await held({})
        } finally {
          if (tab.alive) this.release(tab, name)
        }
      },
    }
  }
}

/** One browser tab. After `kill`, nothing it started can have any further effect on the device. */
export class Tab {
  alive = true
  readonly device: Device
  readonly deps: EditorDeps
  readonly #pendingWrites = new Set<() => void>()
  readonly #rng: Rng

  constructor(device: Device, server: Server, rng: Rng, clock: Clock, newId: () => string, onRequest: (request: SyncRequest) => void) {
    this.device = device
    this.#rng = rng
    const whileAlive = async <T>(work: Promise<T>): Promise<T> => {
      try {
        const result = await work
        return this.alive ? result : never
      } catch (error) {
        if (!this.alive) return never
        throw error
      }
    }

    const storage: Storage = {
      read: (id) => whileAlive(clock.sleep(1 + rng.int(20)).then(() => structuredClone(device.disk.get(id) ?? null))),
      ids: () => whileAlive(clock.sleep(1 + rng.int(20)).then(() => [...device.disk.keys()])),
      write: (id, state) => {
        const copy = structuredClone(state)
        const commit = () => void device.disk.set(id, copy)
        this.#pendingWrites.add(commit)
        return whileAlive(
          clock.sleep(1 + rng.int(300)).then(() => {
            if (!this.#pendingWrites.delete(commit)) return
            if (device.full) throw new Error('QuotaExceededError')
            commit()
          }),
        )
      },
    }

    const exchange = async (request: SyncRequest) => {
      await clock.sleep(1 + rng.int(300))
      if (!device.online) throw new TransportError('unreachable')
      if (!device.login) throw new TransportError('login')
      if (server.chaos && rng.chance(0.06)) {
        server.note(`${device.name}: request delayed past the timeout`)
        clock.after(rng.int(90_000), () => void server.handle(request).catch(() => {}))
        throw new TransportError('unreachable')
      }
      const snapshot = await server.handle(request).catch(() => {
        throw new TransportError('unreachable')
      })
      await clock.sleep(1 + rng.int(300))
      if (!device.online || (server.chaos && rng.chance(0.1))) {
        server.note(`${device.name}: response lost`)
        throw new TransportError('unreachable')
      }
      return snapshot
    }

    this.deps = {
      device: device.name,
      storage,
      transport: {
        sync: (_id, request) => {
          const copy = structuredClone(request)
          onRequest(copy)
          return whileAlive(exchange(copy))
        },
      },
      locks: device.locksFor(this),
      after: (ms, run) => clock.after(ms, () => this.alive && run()),
      newId,
    }
  }

  kill() {
    this.alive = false
    for (const commit of this.#pendingWrites) if (!this.device.full && this.#rng.chance(0.5)) commit()
    this.#pendingWrites.clear()
    this.device.tabs.splice(this.device.tabs.indexOf(this), 1)
    this.device.release(this)
  }
}
