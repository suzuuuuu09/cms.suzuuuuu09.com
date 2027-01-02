import { merge3 } from '../shared/merge.ts'
import type { Action, Snapshot } from '../shared/protocol.ts'

type Version = { rev: number; text: string | null }
type Push = Extract<Action, { kind: 'push' }>
export type OrderKind = 'publish' | 'delete'

/** `text` is what the user saw when ordering. Only exactly that text may be published or deleted. */
type Order = { kind: OrderKind; op: string; pushOp: string; text: string }

/** Everything one browser remembers about one article. Written to storage as a single record. */
export type ArticleState = {
  text: string | null
  base: Version
  lastOp: string | null
  /** What was on disk at startup. An operation whose id starts with `savedAs` was built on `text`, even if the disk never saw it. */
  ancestor: { savedAs: string; text: string } | null
  sending: Push | null
  order: Order | null
  theirs: Version | null
  local: string | null
  foreign: { oid: string; text: string } | null
  settle: string | null
}

/** Each write gets a new `savedAs`, so that an operation can name the saved state it was built on. */
export type SavedArticle = ArticleState & { savedAs: string }

export const operationId = (savedAs: string, unique: string) => `${savedAs}_${unique}`

export type Choice = { mine: string; theirs: string | null }

const UNKNOWN_ARTICLE: ArticleState = {
  text: null,
  base: { rev: 0, text: null },
  lastOp: null,
  ancestor: null,
  sending: null,
  order: null,
  theirs: null,
  local: null,
  foreign: null,
  settle: null,
}

export function openState(saved: SavedArticle | null): ArticleState {
  if (!saved) return UNKNOWN_ARTICLE
  const { savedAs, ...state } = saved
  const opened = state.text === null ? null : { savedAs, text: state.text }
  return { ...state, ancestor: state.ancestor ?? opened }
}

export function choiceOf(state: ArticleState): Choice | null {
  if (state.local !== null && state.text !== null) return { mine: state.text, theirs: state.local }
  const other = state.theirs ?? state.foreign
  return other && state.text !== null ? { mine: state.text, theirs: other.text } : null
}

const hasUnsentText = (state: ArticleState) => state.text !== state.base.text || state.settle !== null

export const hasUnsentWork = (state: ArticleState) => state.sending !== null || state.order !== null || state.local !== null || hasUnsentText(state)

export function input(state: ArticleState, text: string): ArticleState {
  const typedIntoDeleted = state.text === null && state.base.rev > 0
  return { ...state, text, theirs: typedIntoDeleted ? { rev: state.base.rev, text: null } : state.theirs }
}

export function placeOrder(state: ArticleState, kind: OrderKind, newId: () => string): ArticleState {
  if (state.text === null || state.order || choiceOf(state)) return state
  return { ...state, order: { kind, op: newId(), pushOp: newId(), text: state.text } }
}

/** Settles the choice only if it is still the one the user saw. Otherwise a hand-edited text becomes our side of the next choice. */
export function choose(state: ArticleState, text: string | null, seen: Choice): { state: ArticleState; outdated: boolean } {
  const current = choiceOf(state)
  if (current && current.mine === seen.mine && current.theirs === seen.theirs) return { state: settleChoice(state, text), outdated: false }

  const editedByHand = text !== null && text !== seen.mine && text !== seen.theirs
  if (!editedByHand) return { state, outdated: true }
  if (!current && state.text !== null) {
    const merged = merge3(seen.mine, text, state.text)
    return { state: merged === null ? { ...state, text, local: state.text } : input(state, merged), outdated: true }
  }
  return { state: input(state, rebase(text, seen.mine, state.text)), outdated: true }
}

function rebase(text: string, seen: string, current: string | null): string {
  if (current === null) return text
  return merge3(seen, text, current) ?? `${current}\n${text}`
}

function settleChoice(state: ArticleState, text: string | null): ArticleState {
  if (state.local !== null) return text === null ? state : { ...state, text, local: null }
  if (state.theirs) {
    if (text === null && state.theirs.text !== null) throw new Error('only a deleted article can be discarded')
    return { ...state, text, base: state.theirs, theirs: null }
  }
  if (!state.foreign || text === null) return state
  return { ...state, text, settle: state.foreign.oid, foreign: null }
}

export function nextAction(state: ArticleState, newId: () => string): [ArticleState, Action | null] {
  if (state.sending) return [state, state.sending]
  if (state.theirs || state.local !== null) return [state, null]

  const { order, base, settle } = state
  if (order && order.text === base.text && settle === null) return [state, { kind: order.kind, op: order.op, rev: base.rev }]

  const text = order ? order.text : state.text
  if (text === null || !hasUnsentText(state)) return [state, null]
  const sending: Push = { kind: 'push', op: order ? order.pushOp : newId(), rev: base.rev, text, settle }
  return [{ ...state, sending }, sending]
}

export function receive(state: ArticleState, snapshot: Snapshot): { state: ArticleState; orderCancelled: boolean } {
  const origin = originOf(state, snapshot.lastOp)
  const base = origin.text === null ? state.base : { rev: state.base.rev, text: origin.text }
  const settle = state.settle !== null && state.settle === snapshot.foreign?.oid ? state.settle : null
  const merged = integrate(
    { ...state, base, lastOp: snapshot.lastOp, ancestor: null, sending: null, settle, foreign: settle === null ? snapshot.foreign : null },
    { rev: snapshot.rev, text: snapshot.text },
  )

  const { order } = merged
  if (!order) return { state: merged, orderCancelled: false }

  const accepted = snapshot.lastOp === order.op
  const outdated = origin.kind === 'lost-session' || choiceOf(merged) !== null || merged.base.text !== base.text
  const finished = accepted || outdated
  return { state: finished ? { ...merged, order: null } : merged, orderCancelled: outdated && !accepted }
}

type Origin = { kind: 'none' | 'acknowledged' | 'lost-session'; text: string | null }

/** Finds the text that our last operation on the server was built from, so that it is not merged twice. */
function originOf(state: ArticleState, op: string | null): Origin {
  if (op === null || op === state.lastOp) return { kind: 'none', text: null }
  if (op === state.sending?.op) return { kind: 'acknowledged', text: state.sending.text }
  if (op === state.order?.op || op === state.order?.pushOp) return { kind: 'acknowledged', text: state.order.text }
  const builtOnDisk = state.ancestor !== null && op.startsWith(operationId(state.ancestor.savedAs, ''))
  return { kind: 'lost-session', text: builtOnDisk ? state.ancestor!.text : null }
}

function integrate(state: ArticleState, remote: Version): ArticleState {
  const { text, base } = state
  if (state.local !== null || remote.rev <= base.rev) return state

  if (text === null || text === base.text || text === remote.text) return { ...state, text: remote.text, base: remote, theirs: null }

  const merged = base.text !== null && remote.text !== null ? merge3(base.text, text, remote.text) : null
  return merged === null ? { ...state, theirs: remote } : { ...state, text: merged, base: remote, theirs: null }
}
