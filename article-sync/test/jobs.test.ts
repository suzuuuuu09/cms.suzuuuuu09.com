import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { runJob, syncArticle, type Database, type Main, type ServerDeps } from '../src/server/articles.ts'
import type { Action } from '../src/shared/protocol.ts'
import { FakeMain } from './world.ts'

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const AFTER_LEASE = 120_000
const MORE_STEPS_THAN_A_JOB_HAS = 20

type Gate = (before: boolean) => Promise<void>

function setup() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA)
  const main = new FakeMain()
  const clock = { now: 0 }
  let ops = 0

  const connect = (gate: Gate = async () => {}): ServerDeps => {
    const step = async <T>(run: () => T) => {
      await gate(true)
      const result = run()
      await gate(false)
      return result
    }
    const statement = (sql: string, values: (string | number | null)[] = []): ReturnType<Database['prepare']> => ({
      bind: (...next) => statement(sql, next),
      first: <T>() => step(() => (sqlite.prepare(sql).get(...values) as T | undefined) ?? null),
      all: <T>() => step(() => ({ results: sqlite.prepare(sql).all(...values) as T[] })),
      run: () => step(() => ({ meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } })),
    })
    const access: Main = {
      list: async () => [],
      read: () => step(() => ({ head: String(main.head), file: main.file, landed: main.history.flatMap(({ op }) => op ?? []) })),
      commit: ({ op, head, text }) =>
        step(() => {
          if (head !== String(main.head)) throw new Error('head moved')
          main.write({ by: 'worker', op, text })
        }),
    }
    return { db: { prepare: (sql) => statement(sql) }, main: access, now: () => clock.now }
  }

  const act = (kind: 'publish' | 'delete' | 'push', rev: number, text = '') => {
    const op = `op${ops++}`
    const action: Action = kind === 'push' ? { kind, op, rev, text, settle: null } : { kind, op, rev }
    return syncArticle(connect(), 'a', { device: 'pc', action })
  }
  const finish = async () => {
    clock.now += AFTER_LEASE
    await runJob(connect(), 'a')
  }
  const current = () => syncArticle(connect(), 'a', { device: 'pc', action: null })
  return { main, connect, act, finish, current, clock }
}

const stopAt = (target: number, stop: () => Promise<void>): Gate => {
  let step = 0
  return async () => {
    if (step++ === target) await stop()
  }
}

test('a publish or delete stopped at any step is finished by the next run, with exactly one commit', async () => {
  for (const kind of ['publish', 'delete'] as const) {
    let stops = 0
    for (let step = 0; step < MORE_STEPS_THAN_A_JOB_HAS; step++) {
      const world = setup()
      let { rev } = await world.act('push', 0, '本文')
      if (kind === 'delete') {
        rev = (await world.act('publish', rev)).rev
        await world.finish()
      }
      const commits = world.main.history.length
      await world.act(kind, rev)

      const stopped = Promise.withResolvers<'stopped'>()
      const gate = stopAt(step, () => {
        stopped.resolve('stopped')
        return new Promise<void>(() => {})
      })
      world.clock.now += AFTER_LEASE
      if ((await Promise.race([runJob(world.connect(gate), 'a'), stopped.promise])) === 'stopped') stops++
      await world.finish()

      assert.equal(world.main.file?.text ?? null, kind === 'publish' ? '本文' : null)
      assert.equal(world.main.history.length, commits + 1)
      assert.equal((await world.current()).job, null)
    }
    assert.ok(stops >= 8, `only ${stops} steps were stopped`)
  }
})

test('a job paused at any step cannot bring back an article deleted meanwhile', async () => {
  const cases = Array.from({ length: MORE_STEPS_THAN_A_JOB_HAS }, (_, step) => [{ step, outsiderWroteTheSame: false }, { step, outsiderWroteTheSame: true }]).flat()
  for (const { step, outsiderWroteTheSame } of cases) {
    const world = setup()
    const { rev } = await world.act('push', 0, '本文')
    const published = await world.act('publish', rev)

    const paused = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const gate = stopAt(step, () => {
      paused.resolve()
      return resume.promise
    })
    const slow = runJob(world.connect(gate), 'a')
    await Promise.race([paused.promise, slow])

    if (outsiderWroteTheSame) world.main.write({ by: 'outsider', op: null, text: '本文' })
    await world.finish()
    await world.act('delete', published.rev)
    await world.finish()
    resume.resolve()
    await slow

    assert.equal(world.main.file, null, `paused at step ${step}`)
  }
})

test('an edit that arrives during a publish is saved but not published', async () => {
  const world = setup()
  const { rev } = await world.act('push', 0, '承認した本文')
  const accepted = await world.act('publish', rev)
  assert.equal(accepted.job?.kind, 'publish')
  const edited = await world.act('push', accepted.rev, '承認していない本文')
  await world.finish()

  assert.equal(edited.text, '承認していない本文')
  assert.equal(world.main.file?.text, '承認した本文')
  assert.equal((await world.current()).text, '承認していない本文')
})

test('an edit made on the old revision cannot undo a delete that is still running', async () => {
  const world = setup()
  const { rev } = await world.act('push', 0, '本文')
  const deleted = await world.act('delete', rev)
  const late = await world.act('push', rev, '別端末の編集')

  assert.equal(deleted.text, null)
  assert.equal(late.text, null)
  assert.equal(late.rev, deleted.rev)
})

test('a file changed by an outsider is never overwritten, and the user is shown both', async () => {
  const world = setup()
  const { rev } = await world.act('push', 0, '自分')
  await world.act('publish', rev)
  world.main.write({ by: 'outsider', op: null, text: '外部' })
  await world.finish()

  const snapshot = await world.current()
  assert.equal(world.main.file?.text, '外部')
  assert.equal(snapshot.text, '自分')
  assert.equal(snapshot.foreign?.text, '外部')
})
