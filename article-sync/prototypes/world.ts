export type Rng = { next(): number; int(n: number): number; chance(p: number): boolean; id(): string }

export function createRng(seed: number): Rng {
  let s = (seed * 2654435761) >>> 0
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  return { next, int, chance: (p) => next() < p, id: () => int(2 ** 32).toString(36) + int(2 ** 32).toString(36) }
}

export class Disk {
  full = false
  data: unknown = null
  write(value: unknown): boolean {
    if (this.full) return false
    this.data = structuredClone(value)
    return true
  }
  read<T>(): T | null {
    return structuredClone(this.data) as T | null
  }
}

export class GitHub {
  limited = false
  main: string | null = null
}

export type Exchange = Generator<any, void, any>

export interface Client {
  text: string
  choice: { mine: string; theirs: string | null } | null
  gone: boolean
  type(text: string): void
  persist(): boolean
  sync(): Exchange
  publish(): Exchange
  remove(): Exchange
  choose(text: string | null): void
}

export interface Server {
  handle(request: any): any
  text(): string | null
  bytes(): number
}

export interface Candidate {
  name: string
  server(initial: string, github: GitHub): Server
  client(device: string, disk: Disk, rng: Rng, server: Server): Client
}
