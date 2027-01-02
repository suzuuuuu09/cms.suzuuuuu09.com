import { once } from 'node:events'
import { availableParallelism } from 'node:os'
import { parseArgs } from 'node:util'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { runScenario, type Result } from './scenario.ts'

const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '10000' },
    from: { type: 'string', default: '1' },
    steps: { type: 'string', default: '60' },
    seed: { type: 'string' },
    jobs: { type: 'string', default: String(Math.max(1, availableParallelism() - 2)) },
  },
})
const steps = Number(values.steps)
const BATCH = 50

if (!isMainThread) {
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    console[method] = () => {
      throw new Error(`product code called console.${method}`)
    }
  }
  const { next, until } = workerData as { next: SharedArrayBuffer; until: number }
  const cursor = new Int32Array(next)
  for (let from = Atomics.add(cursor, 0, BATCH); from < until; from = Atomics.add(cursor, 0, BATCH)) {
    for (let seed = from; seed < Math.min(from + BATCH, until); seed++) parentPort!.postMessage(await runScenario(seed, steps))
  }
} else if (values.seed) {
  const result = await runScenario(Number(values.seed), steps, (line) => console.log(line))
  console.log(result)
  process.exitCode = result.violations.length ? 1 : 0
} else {
  const from = Number(values.from)
  const until = from + Number(values.runs)
  const next = new SharedArrayBuffer(4)
  new Int32Array(next)[0] = from

  const results: Result[] = []
  const began = performance.now()
  await Promise.all(
    Array.from({ length: Number(values.jobs) }, async () => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { next, until }, argv: process.argv.slice(2) })
      worker.on('message', (result: Result) => results.push(result))
      await once(worker, 'exit')
    }),
  )

  const failed = results.filter((result) => result.violations.length).sort((a, b) => a.seed - b.seed)
  const seen: Record<string, number> = {}
  for (const result of results) for (const [what, times] of Object.entries(result.seen)) seen[what] = (seen[what] ?? 0) + times
  console.log(`${results.length} of ${values.runs} runs finished in ${((performance.now() - began) / 1000).toFixed(0)}s, ${steps} events each, seeds ${from}-${until - 1}`)
  console.log('happened:')
  for (const what of Object.keys(seen).sort()) console.log(`  ${String(seen[what]).padStart(7)}  ${what}`)
  console.log(`runs that broke a rule: ${failed.length}`)
  for (const rule of new Set(failed.flatMap((result) => result.violations))) {
    const seeds = failed.filter((result) => result.violations.includes(rule)).map(({ seed }) => seed)
    console.log(`  ${rule}: ${seeds.length} runs, seeds ${seeds.slice(0, 5).join(' ')}`)
  }
  process.exitCode = failed.length || results.length !== Number(values.runs) ? 1 : 0
}
