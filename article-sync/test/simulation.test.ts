import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runScenario } from './scenario.ts'

test('no rule is broken in 200 random orders of events', async () => {
  for (let seed = 1; seed <= 200; seed++) assert.deepEqual((await runScenario(seed, 60)).violations, [], `seed ${seed}`)
})

test('the same seed gives exactly the same order of events', async () => {
  const once = await runScenario(7, 60)
  const again = await runScenario(7, 60)
  const other = await runScenario(11, 60)
  assert.equal(once.digest, again.digest)
  assert.notEqual(once.digest, other.digest)
})
