import type { JobProblem, Refusal, Snapshot, SyncRequest } from '../shared/protocol.ts'
import * as article from './state.ts'
import type { ArticleState, Choice, OrderKind, SavedArticle } from './state.ts'

const SAVE_DELAY_MS = 300
const SAVE_RETRY_MS = 1_000
const SEND_DELAY_MS = 1_000
const POLL_MS = 5_000
const RETRY_MIN_MS = 2_000
const RETRY_MAX_MS = 60_000
const BACKGROUND_SEND_MS = 30_000
const BACKGROUND_EXCHANGES = 10
const CLOSE_EXCHANGES = 5

export type Problem = 'login' | 'rejected' | 'unreachable'

export class TransportError extends Error {
  readonly problem: Problem
  constructor(problem: Problem) {
    super(problem)
    this.problem = problem
  }
}

export type Storage = {
  read(id: string): Promise<SavedArticle | null>
  write(id: string, state: SavedArticle): Promise<void>
  ids(): Promise<string[]>
}

export type Locks = {
  request(name: string, options: { ifAvailable?: boolean; signal?: AbortSignal }, held: (lock: unknown) => Promise<void>): Promise<void>
}

export type EditorDeps = {
  device: string
  storage: Storage
  transport: { sync(id: string, request: SyncRequest): Promise<Snapshot> }
  locks: Locks
  after(ms: number, run: () => void): () => void
  newId(): string
}

export type EditorView = {
  editable: boolean
  /** False until the server has once told this browser about the article. */
  known: boolean
  text: string | null
  notOnDisk: boolean
  storageFailed: boolean
  unsent: boolean
  problem: Problem | null
  choice: Choice | null
  ordering: OrderKind | null
  /** The last `choose` was based on an outdated screen, so nothing was settled. */
  choiceOutdated: boolean
  orderCancelled: boolean
  refusal: Refusal | null
  live: boolean
  job: { kind: OrderKind; problem: JobProblem | null } | null
}

const isSameState = (a: ArticleState, b: ArticleState) => (Object.keys(a) as (keyof ArticleState)[]).every((key) => a[key] === b[key])

/** Edits one article. Waits until no other tab of this browser edits it. */
export class Editor {
  /** Resolves to true once this tab may edit, or to false if it never will. */
  readonly opened: Promise<boolean>
  readonly #id: string
  readonly #deps: EditorDeps
  readonly #onChange: (view: EditorView) => void
  readonly #abort = new AbortController()
  readonly #released = Promise.withResolvers<void>()

  #state: ArticleState | null = null
  #stored: ArticleState | null = null
  #storedAs = 'new'
  #closed = false
  #storageFailed = false
  #orderCancelled = false
  #choiceOutdated = false
  #problem: Problem | null = null
  #failures = 0
  #server: Pick<Snapshot, 'live' | 'job' | 'refusal'> = { live: false, job: null, refusal: null }

  #writes: Promise<void> = Promise.resolve()
  #exchange: Promise<boolean> | null = null
  #composition: PromiseWithResolvers<void> | null = null
  #cancelSave: (() => void) | null = null
  #cancelSync: (() => void) | null = null
  #syncIsSoon = false

  constructor(id: string, deps: EditorDeps, onChange: (view: EditorView) => void = () => {}, onlyIfFree = false) {
    this.#id = id
    this.#deps = deps
    this.#onChange = onChange
    this.opened = this.#open(onlyIfFree)
  }

  get view(): EditorView {
    const state = this.#state
    return {
      editable: state !== null && !this.#closed,
      known: state !== null && state.base.rev > 0,
      text: state?.text ?? null,
      notOnDisk: state !== this.#stored,
      storageFailed: this.#storageFailed,
      unsent: state !== null && article.hasUnsentWork(state),
      problem: this.#problem,
      choice: state && article.choiceOf(state),
      ordering: state?.order?.kind ?? null,
      choiceOutdated: this.#choiceOutdated,
      orderCancelled: this.#orderCancelled,
      refusal: this.#server.refusal,
      live: this.#server.live,
      job: this.#server.job,
    }
  }

  input(text: string) {
    this.#choiceOutdated = false
    this.#update((state) => article.input(state, text))
    if (this.#failures === 0) this.#scheduleSync(SEND_DELAY_MS)
  }

  compositionStart() {
    this.#composition ??= Promise.withResolvers()
  }

  compositionEnd() {
    this.#composition?.resolve()
    this.#composition = null
    this.#scheduleSync(SEND_DELAY_MS)
  }

  order(kind: OrderKind) {
    this.#orderCancelled = false
    this.#choiceOutdated = false
    this.#update((state) => article.placeOrder(state, kind, this.#newOperationId))
    this.wake()
  }

  /**
   * Settles a conflict with one side or an edited text. `null` accepts that the article was deleted.
   * `seen` is the `view.choice` that the user was looking at. If it has changed since, `view.choiceOutdated` is set and the user has to choose again.
   */
  choose(text: string | null, seen: Choice) {
    this.#update((state) => {
      const chosen = article.choose(state, text, seen)
      this.#choiceOutdated = chosen.outdated
      return chosen.state
    })
    this.#onChange(this.view)
    this.wake()
  }

  /** Call after a login or when the network returns, to avoid waiting for the next retry. */
  wake() {
    this.#failures = 0
    this.#scheduleSync(0)
  }

  syncNow(): Promise<boolean> {
    if (!this.#state || this.#closed || this.#composition) return Promise.resolve(false)
    this.#exchange ??= this.#exchangeOnce().finally(() => {
      this.#exchange = null
      this.#scheduleSync(this.#nextSyncDelay())
    })
    return this.#exchange
  }

  /** Returns false, and stays open, while the text is neither on this device nor on the server. */
  async close(): Promise<boolean> {
    for (let i = 0; i < CLOSE_EXCHANGES; i++) {
      await this.#save()
      if (this.#isKept() || !(await this.syncNow())) break
    }
    if (!this.#isKept()) return false

    this.release()
    return true
  }

  /** Closes at once. Text that is neither on this device nor on the server is lost. */
  release() {
    this.#closed = true
    this.#cancelSave?.()
    this.#cancelSync?.()
    this.#abort.abort()
    this.#released.resolve()
    this.#onChange(this.view)
  }

  #isKept() {
    const state = this.#state
    return state === this.#stored || (state !== null && !state.theirs && !article.hasUnsentWork(state))
  }

  async #open(onlyIfFree: boolean): Promise<boolean> {
    const opened = Promise.withResolvers<boolean>()
    const options = onlyIfFree ? { ifAvailable: true } : { signal: this.#abort.signal }
    const held = async (lock: unknown) => {
      if (!lock || this.#closed) return
      const saved = await this.#deps.storage.read(this.#id)
      this.#state = article.openState(saved)
      this.#stored = this.#state
      this.#storedAs = saved?.savedAs ?? this.#storedAs
      opened.resolve(true)
      this.#onChange(this.view)
      this.#scheduleSync(0)
      await this.#released.promise
    }
    this.#deps.locks.request(`article:${this.#id}`, options, held).then(
      () => opened.resolve(false),
      (error: unknown) => (this.#abort.signal.aborted ? opened.resolve(false) : opened.reject(error)),
    )
    return opened.promise
  }

  #newOperationId = () => article.operationId(this.#storedAs, this.#deps.newId())

  #update(change: (state: ArticleState) => ArticleState) {
    if (!this.#state || this.#closed) return
    const next = change(this.#state)
    if (isSameState(next, this.#state)) return
    this.#state = next
    this.#scheduleSave(SAVE_DELAY_MS)
    this.#onChange(this.view)
  }

  #scheduleSave(ms: number) {
    this.#cancelSave ??= this.#deps.after(ms, () => void this.#save())
  }

  #save(): Promise<void> {
    this.#cancelSave?.()
    this.#cancelSave = null
    this.#writes = this.#writes.then(() => this.#write())
    return this.#writes
  }

  async #write() {
    const writing = this.#state
    if (!writing || writing === this.#stored || this.#closed) return
    const savedAs = this.#deps.newId()
    try {
      await this.#deps.storage.write(this.#id, { ...writing, savedAs })
      this.#stored = writing
      this.#storedAs = savedAs
      this.#storageFailed = false
    } catch {
      this.#storageFailed = true
      this.#scheduleSave(SAVE_RETRY_MS)
    }
    this.#onChange(this.view)
  }

  async #exchangeOnce(): Promise<boolean> {
    await this.#save()
    this.#dropOrderThatCouldNotBeSaved()
    const [sending, action] = article.nextAction(this.#state!, this.#newOperationId)
    this.#update(() => sending)
    await this.#save()

    let snapshot: Snapshot
    try {
      snapshot = await this.#deps.transport.sync(this.#id, { device: this.#deps.device, action })
    } catch (error) {
      this.#problem = error instanceof TransportError ? error.problem : 'unreachable'
      this.#failures++
      if (this.#problem === 'rejected') this.#update((state) => ({ ...state, sending: null }))
      this.#onChange(this.view)
      return false
    }

    while (this.#composition) await this.#composition.promise
    if (this.#closed) return false
    this.#problem = null
    this.#failures = 0
    this.#server = { live: snapshot.live, job: snapshot.job, refusal: snapshot.refusal }
    this.#update((state) => {
      const received = article.receive(state, snapshot)
      this.#orderCancelled ||= received.orderCancelled
      return received.state
    })
    await this.#save()
    return true
  }

  #dropOrderThatCouldNotBeSaved() {
    const op = this.#state?.order?.op
    if (op === undefined || op === this.#stored?.order?.op) return
    this.#orderCancelled = true
    this.#update((state) => ({ ...state, order: null }))
  }

  #scheduleSync(ms: number) {
    if (this.#closed || !this.#state) return
    if (this.#syncIsSoon && ms >= SEND_DELAY_MS) return
    this.#cancelSync?.()
    this.#syncIsSoon = ms <= SEND_DELAY_MS
    this.#cancelSync = this.#deps.after(ms, () => {
      this.#syncIsSoon = false
      void this.syncNow()
    })
  }

  #nextSyncDelay() {
    if (this.#failures > 0) return Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (this.#failures - 1))
    const { unsent, choice } = this.view
    return unsent && !choice ? SEND_DELAY_MS : POLL_MS
  }
}

/** Sends what closed tabs left behind, for every article that no tab is editing. */
export async function sendUnsent(deps: EditorDeps) {
  for (const id of await deps.storage.ids()) {
    const saved = await deps.storage.read(id)
    if (!saved || !article.hasUnsentWork(saved) || article.choiceOf(saved)) continue

    const editor = new Editor(id, deps, undefined, true)
    if (!(await editor.opened)) continue
    for (let i = 0; i < BACKGROUND_EXCHANGES && editor.view.unsent && !editor.view.choice; i++) {
      if (!(await editor.syncNow())) break
    }
    if (!(await editor.close())) editor.release()
  }
}

export function keepSendingUnsent(deps: EditorDeps) {
  const again = () => deps.after(BACKGROUND_SEND_MS, run)
  const run = () => void sendUnsent(deps).then(again, again)
  run()
}
