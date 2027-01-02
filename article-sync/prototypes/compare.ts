import { once } from 'node:events'
import { availableParallelism } from 'node:os'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { snapshot } from './a-snapshot.ts'
import { crdt } from './b-crdt.ts'
import { revisions } from './c-revisions.ts'
import { Disk, GitHub, createRng, type Candidate, type Client, type Exchange } from './world.ts'

const PARAGRAPHS = 20
const FILLER = '旅の記録をここに書く。'.repeat(8)
const ARTICLE = ['---', 'title: 春の旅', 'date: 2027-01-01', 'x-unknown: {keep: true}', '---', '']
  .concat(Array.from({ length: PARAGRAPHS }, (_, i) => [`${i}番 ${FILLER}`, '']).flat())
  .join('\n')

type Flight = { gen: Exchange; request: any; reply: any; arrived: boolean }
type Device = { name: string; disk: Disk; client: Client; flight: Flight | null; online: boolean; login: boolean; volatile: Set<string> }
type Outcome = { lost: string[]; diverged: boolean; unwantedMain: boolean; brokenDate: number; inventedLines: number; conflicts: number; requests: number; sent: number; stored: number }

const tokensIn = (text: string) => text.match(/«[^»]+»/g) ?? []

export function run(candidate: Candidate, seed: number, steps: number, disjoint: boolean, trace = false): Outcome {
  const rng = createRng(seed)
  const ids = createRng(seed + 7_000_000)
  const github = new GitHub()
  const server = candidate.server(ARTICLE, github)
  const late: any[] = []
  const live = new Set<string>()
  const retired = new Set<string>()
  const seenLines = new Set(ARTICLE.split('\n'))
  const outcome: Outcome = { lost: [], diverged: false, unwantedMain: false, brokenDate: 0, inventedLines: 0, conflicts: 0, requests: 0, sent: 0, stored: 0 }
  let counter = 0

  const devices: Device[] = ['phone', 'pc'].map((name) => {
    const disk = new Disk()
    const client = candidate.client(name, disk, ids, server)
    client.persist()
    return { name, disk, client, flight: null, online: true, login: true, volatile: new Set() }
  })
  const log = (...parts: unknown[]) => trace && console.log(...parts)
  const retire = (tokens: string[]) => tokens.forEach((t) => retired.add(t))

  const deliver = (request: any) => {
    const mainBefore = github.main
    const textBefore = server.text()
    log('  server', request.kind, request.device, request.op, request.rev)
    const reply = structuredClone(server.handle(request))
    if (github.main !== mainBefore && request.kind !== 'publish' && request.kind !== 'delete') outcome.unwantedMain = true
    if (request.kind === 'delete' && textBefore !== null && github.main === null && server.text() === null) retire(tokensIn(textBefore))
    return reply
  }

  const advance = (device: Device, reply?: any) => {
    const flight = device.flight!
    const hadChoice = device.client.choice !== null
    const result = flight.gen.next(reply)
    if (!hadChoice && device.client.choice) outcome.conflicts++
    log('reply', device.name, flight.request?.kind, device.client.choice ? 'CHOICE' : '', 'sees', tokensIn(device.client.text).join(''))
    if (result.done) {
      device.flight = null
      return
    }
    flight.request = structuredClone(result.value)
    flight.arrived = false
    outcome.requests++
    outcome.sent += Buffer.byteLength(JSON.stringify(flight.request, (_, v) => (v instanceof Uint8Array ? 'x'.repeat(v.length) : v)))
  }
  const start = (device: Device, gen: Exchange) => {
    device.flight = { gen, request: null, reply: null, arrived: false }
    advance(device)
  }

  const type = (device: Device, index: number) => {
    const { client } = device
    if (client.gone) return
    const token = `«${index}${String.fromCharCode(97 + rng.int(26))}${counter++}»`
    const lines = client.text.split('\n')
    const half = PARAGRAPHS / 2
    const slot = disjoint ? rng.int(half - 1) + index * half : rng.int(PARAGRAPHS)
    const at = lines.findIndex((line) => line.startsWith(`${slot}番 `))
    const action = rng.int(10)
    if (action === 0 && (!disjoint || index === 0)) {
      const date = lines.findIndex((line) => line.startsWith('date: '))
      if (date >= 0) lines[date] = `date: 2027-${String(rng.int(12) + 1).padStart(2, '0')}-${String(rng.int(28) + 1).padStart(2, '0')}`
    } else if (at < 0) return
    else {
      if (action < 4) {
        retire(tokensIn(lines[at]))
        lines[at] = `${slot}番 ${token}${FILLER}`
      } else if (action < 8) lines[at] += token
      else lines.splice(at + 1, 0, '', `追記${token}`)
      live.add(token)
      device.volatile.add(token)
    }
    client.type(lines.join('\n'))
    client.text.split('\n').forEach((line) => seenLines.add(line))
    log('type', device.name, token)
  }

  const choose = (device: Device) => {
    const choice = device.client.choice
    if (!choice) return
    const pick = choice.theirs === null ? rng.int(2) : rng.int(3)
    const text = pick === 0 ? choice.mine : pick === 1 ? choice.theirs : `${choice.mine}\n${choice.theirs}`
    const kept = new Set(tokensIn(text ?? ''))
    retire([...tokensIn(choice.mine), ...tokensIn(choice.theirs ?? '')].filter((t) => !kept.has(t)))
    device.client.choose(text)
    log('choose', device.name, ['mine', 'theirs', 'both'][pick])
  }

  const crash = (device: Device) => {
    device.volatile.forEach((t) => live.delete(t))
    device.volatile.clear()
    device.flight = null
    device.client = candidate.client(device.name, device.disk, ids, server)
    log('crash', device.name)
  }

  const persist = (device: Device) => {
    const saved = device.client.persist()
    if (saved) device.volatile.clear()
    log('persist', device.name, saved)
  }

  for (let step = 0; step < steps; step++) {
    const index = rng.int(2)
    const device = devices[index]
    const roll = rng.int(100)
    if (roll < 30) type(device, index)
    else if (roll < 42) persist(device)
    else if (roll < 78) {
      const { flight } = device
      if (!flight) start(device, device.client.sync())
      else if (flight.arrived) advance(device, flight.reply)
      else if (!device.online || !device.login) device.flight = null
      else if (rng.chance(0.08)) {
        late.push(flight.request)
        device.flight = null
      } else {
        flight.reply = deliver(flight.request)
        flight.arrived = true
        if (rng.chance(0.15)) device.flight = null
      }
    } else if (roll < 81) device.online = !device.online
    else if (roll < 86) crash(device)
    else if (roll < 88) {
      if (!process.env.NO_FULL) device.disk.full = !device.disk.full
      log('full', device.name, device.disk.full)
    }
    else if (roll < 90) device.login = !device.login
    else if (roll < 92) github.limited = !github.limited
    else if (roll < 95) {
      if (!device.flight) start(device, device.client.publish())
    } else if (roll < 96) {
      if (!device.flight && !disjoint && rng.chance(0.4)) start(device, device.client.remove())
    } else if (roll < 98) {
      if (late.length) deliver(late.splice(rng.int(late.length), 1)[0])
    } else choose(device)
  }

  const settle = () => {
    for (let round = 0; round < 12; round++)
      for (const device of devices) {
        if (!device.flight) start(device, device.client.sync())
        while (device.flight) advance(device, device.flight.arrived ? device.flight.reply : deliver(device.flight.request))
      }
  }
  const visible = () => devices.flatMap(({ client }) => [client.text, client.choice?.mine, client.choice?.theirs]).join('\n')
  const findLost = () => {
    const text = visible()
    for (const t of live) if (!retired.has(t) && !text.includes(t)) outcome.lost.push(t)
  }

  log('--- settle')
  github.limited = false
  for (const device of devices) Object.assign(device, { online: true, login: true })
  for (const device of devices) device.disk.full = false
  settle()
  findLost()
  for (let round = 0; round < 10 && devices.some((d) => d.client.choice); round++) {
    choose(devices[devices[0].client.choice ? 0 : 1])
    settle()
  }
  findLost()

  log('end', devices.map((d) => ({ choice: d.client.choice !== null, gone: d.client.gone })), 'server', server.text()?.length)
  outcome.diverged = devices[0].client.text !== devices[1].client.text || devices.some((d) => d.client.choice !== null) || (server.text() ?? '') !== devices[0].client.text
  const finalLines = devices[0].client.text.split('\n')
  outcome.brokenDate = finalLines.filter((line) => line.startsWith('date: ') && !/^date: 2027-\d\d-\d\d$/.test(line)).length
  outcome.inventedLines = finalLines.filter((line) => !seenLines.has(line)).length
  outcome.stored = server.bytes()
  return outcome
}

const COUNTED = ['lost', 'diverged', 'unwantedMain', 'conflicts', 'brokenDate', 'inventedLines'] as const
type Totals = Record<(typeof COUNTED)[number] | 'requests' | 'sent' | 'stored', number> & { bad: number[] }

const measure = (candidate: Candidate, disjoint: boolean, steps: number, seeds: number[]): Totals => {
  const totals: Totals = { lost: 0, diverged: 0, unwantedMain: 0, conflicts: 0, brokenDate: 0, inventedLines: 0, requests: 0, sent: 0, stored: 0, bad: [] }
  for (const seed of seeds) {
    const r = run(candidate, seed, steps, disjoint)
    totals.lost += r.lost.length ? 1 : 0
    totals.diverged += Number(r.diverged)
    totals.unwantedMain += Number(r.unwantedMain)
    totals.conflicts += r.conflicts
    totals.brokenDate += r.brokenDate ? 1 : 0
    totals.inventedLines += r.inventedLines ? 1 : 0
    totals.requests += r.requests
    totals.sent += r.sent
    totals.stored += r.stored
    if (r.lost.length || r.diverged || r.unwantedMain) totals.bad.push(seed)
  }
  return totals
}

const candidates = [snapshot, crdt, revisions].filter((c) => !process.env.ONLY || c.name.startsWith(process.env.ONLY))
const [count = '1000', steps = '80', only, seedArg, disjointArg] = process.argv.slice(2)

if (!isMainThread) {
  const { candidate, disjoint, steps, seeds } = workerData
  parentPort!.postMessage(measure(candidates[candidate], disjoint, steps, seeds))
} else if (seedArg) {
  console.log(run(candidates[Number(only)], Number(seedArg), Number(steps), disjointArg === 'disjoint', true))
} else {
  const shards = 20
  const jobs = [false, true].flatMap((disjoint) =>
    candidates.flatMap((_, candidate) =>
      Array.from({ length: shards }, (_, shard) => ({
        candidate,
        disjoint,
        steps: Number(steps),
        seeds: Array.from({ length: Number(count) }, (_, i) => i + 1).filter((seed) => seed % shards === shard),
      })),
    ),
  )
  const results: Totals[] = []
  let nextJob = 0
  const lane = async () => {
    while (nextJob < jobs.length) {
      const index = nextJob++
      const worker = new Worker(new URL(import.meta.url), { workerData: jobs[index] })
      results[index] = (await once(worker, 'message'))[0]
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, availableParallelism() - 2) }, lane))

  for (const disjoint of [false, true]) {
    console.log(disjoint ? `\n離れた段落だけを編集 (${count}通り)` : `同じ段落も編集、公開と削除あり (${count}通り)`)
    console.table(
      candidates.map((candidate, c) => {
        const mine = results.filter((_, i) => jobs[i].candidate === c && jobs[i].disjoint === disjoint)
        const total = (key: Exclude<keyof Totals, 'bad'>) => mine.reduce((sum, r) => sum + r[key], 0)
        return {
          案: candidate.name,
          文字消失: total('lost'),
          不一致: total('diverged'),
          勝手に公開: total('unwantedMain'),
          選択要求: total('conflicts'),
          壊れた日付: total('brokenDate'),
          誰も書いていない行: total('inventedLines'),
          'KB/送信': +(total('sent') / total('requests') / 1000).toFixed(1),
          'サーバーKB': +(total('stored') / Number(count) / 1000).toFixed(1),
          失敗した種: mine.flatMap((r) => r.bad).sort((a, b) => a - b).slice(0, 3).join(' ') || '-',
        }
      }),
    )
  }
}
