import { createHash } from 'node:crypto'
import { Editor, keepSendingUnsent } from '../src/client/editor.ts'
import { choiceOf, hasUnsentWork, type Choice } from '../src/client/state.ts'
import type { EditorView } from '../src/client/editor.ts'
import { Clock, Device, ID, Server, Tab, createRng, type Row } from './world.ts'

const PARAGRAPHS = 8
const KEPT_LINES = ['---', 'x-unknown:   {keep: [1,  2], "順序": true}', ':::未知の記法{a=1}  ', '[[wiki|リンク]] ^id\t', '<!-- 残す -->']
export const ARTICLE = [
  KEPT_LINES[0],
  'title: 春の旅',
  'date: 2027-01-01',
  KEPT_LINES[1],
  KEPT_LINES[0],
  '',
  ...Array.from({ length: PARAGRAPHS }, (_, i) => [`${i}番 本文`, '']).flat(),
  ...KEPT_LINES.slice(2),
].join('\n')

export const MODES = ['outsider', 'same-places', 'new-article', 'separate-places'] as const
export type Mode = (typeof MODES)[number]
export type Result = { seed: number; mode: Mode; violations: string[]; seen: Record<string, number>; digest: string }

const ARTICLE_STATES = ['未作成', '下書きあり', '下書きあり・公開中', '下書きあり・削除中', '下書きあり・mainが外で変更', '削除済み', '削除済み・削除中']

const articleState = (row: Row) => {
  if (row.rev === 0) return '未作成'
  const job = row.job_kind === null ? '' : row.job_kind === 'publish' ? '・公開中' : '・削除中'
  return `${row.text === null ? '削除済み' : '下書きあり'}${job}${row.foreign_oid === null ? '' : '・mainが外で変更'}`
}

const screenState = (view: EditorView) => {
  if (!view.editable) return '編集できない（別タブが使用中、または閉じた）'
  if (view.choice) return view.choice.theirs === null ? '選択待ち（別端末で削除）' : '選択待ち（競合）'
  if (view.text === null) return '記事なし'
  if (view.ordering) return view.ordering === 'publish' ? '公開を依頼中' : '削除を依頼中'
  return view.unsent ? '未送信' : '同期済み'
}

type Token = { text: string; tab: Tab; typedAt: number; safe: boolean }
type Press = { kind: 'publish' | 'delete'; text: string; op: string | null; accepted: boolean; committed: boolean }
type Screen = { tab: Tab; editor: Editor; composing: boolean; typed: string | null; lastText: string | null; choosing: boolean; state: string; deciding: { seen: Choice; text: string | null; added: string } | null }

const tokensIn = (text: string) => text.match(/«[^»]+»/g) ?? []

export async function runScenario(seed: number, steps: number, print?: (line: string) => void): Promise<Result> {
  const mode = MODES[seed % MODES.length]!
  const rng = createRng(seed)
  const clock = new Clock()
  const server = new Server(rng, clock)
  const devices = [new Device('phone', clock), new Device('pc', clock)] as const
  const screens = new Map<Tab, Screen>()

  const violations: string[] = []
  const seen: Record<string, number> = {}
  const digest = createHash('sha256')
  const count = (what: string) => (seen[what] = (seen[what] ?? 0) + 1)
  const log = (what: string) => {
    const line = `${((clock.now - 1_000_000) / 1000).toFixed(3).padStart(9)}s ${what}`
    digest.update(line)
    print?.(line)
  }
  const violate = (rule: string, detail: string) => {
    log(`VIOLATION ${rule}: ${detail}`)
    violations.push(rule)
  }

  const live = new Map<string, Token>()
  const retired = new Set<string>()
  const presses = new Map<Device, Press>()
  const byOp = new Map<string, Press>()
  const requestedBy = new Map<string, Device>()
  const restorers = new Set<Device>()
  let lastAccepted: Press | null = null
  let inMainSinceAccepted: (string | null)[] = []
  let sequence = 0
  let ids = 0
  const newId = () => `op${ids++}`
  const retire = (tokens: Iterable<string>) => [...tokens].forEach((token) => retired.add(token))

  server.note = (what) => {
    log(what)
    count(what.replace(/^(phone|pc): /, ''))
  }

  const checkKept = (where: string, text: string | null) => {
    if (text !== null && KEPT_LINES.some((line) => !text.split('\n').includes(line))) violate('unknown-syntax-changed', where)
  }

  const observeDatabase = (before: Row | null, after: Row | null) => {
    if (!after) return
    checkKept('draft', after.text)
    const state = articleState(after)
    count(`server: ${state}`)
    if (!ARTICLE_STATES.includes(state)) violate('unknown-state', state)
    if (after.rev !== before?.rev) log(`server rev ${after.rev} ${after.text === null ? 'deleted' : tokensIn(after.text).join('')}`)
    if (before?.job_op && after.job_op === before.job_op && after.rev !== before.rev) count('edit arrived during a publish or delete')

    if (after.job_op && after.job_op !== before?.job_op) {
      const press = byOp.get(after.job_op)
      log(`accepted ${after.job_kind} ${after.job_op}`)
      if (!press || press.kind !== after.job_kind) return violate('published-without-order', `${after.job_kind} ${after.job_op}`)
      if (press.accepted) violate('order-accepted-twice', after.job_op)
      const text = press.kind === 'publish' ? after.job_text : (before?.text ?? null)
      if (text !== press.text) violate('published-unseen-text', after.job_op)
      if (press.kind === 'delete' && after.text !== null) violate('deleted-draft-remains', after.job_op)
      press.accepted = true
      lastAccepted = press
      inMainSinceAccepted = [server.main.file?.text ?? null]
      if (press.kind === 'delete') retire(tokensIn(press.text))
    }
    if (before?.job_op && !after.job_op) log(`finished ${before.job_kind} ${before.job_op}`)

    const revived = before && before.rev > 0 && before.text === null && after.text !== null
    const fromMain = before?.job_op && !after.job_op && inMainSinceAccepted.includes(after.text)
    if (revived && !fromMain && !restorers.size) violate('deleted-article-revived', `rev ${after.rev}`)
    if (before?.text !== null && after.text === null) restorers.clear()
  }
  server.onChange = observeDatabase

  server.main.onCommit = (commit) => {
    inMainSinceAccepted.push(commit.text)
    log(`main: ${commit.by} ${commit.text === null ? 'deletes' : `writes ${tokensIn(commit.text).join('')}`}`)
    if (commit.by !== 'worker') return
    checkKept('main', commit.text)
    const press = byOp.get(commit.op ?? '')
    if (!press?.accepted || commit.text !== (press.kind === 'publish' ? press.text : null)) return violate('published-without-order', `commit ${commit.op}`)
    if (press !== lastAccepted) violate('outdated-commit-landed', `commit ${commit.op}`)
    if (press.committed) violate('committed-twice', `commit ${commit.op}`)
    press.committed = true
    if (mode === 'outsider' && server.chaos && rng.chance(0.3)) {
      const previous = server.main.history[1]?.text ?? null
      clock.after(rng.int(20_000), () => {
        if (server.main.file?.text !== (commit.text ?? undefined)) return
        count('outsider undid a publish or delete')
        server.main.write({ by: 'outsider', op: null, text: previous })
      })
    }
  }

  const openTab = (device: Device, editing = true) => {
    const tab = new Tab(device, server, rng, clock, newId, ({ action }) => {
      if (!action) return
      requestedBy.set(action.op, device)
      if (action.kind === 'push' || byOp.has(action.op)) return
      const press = presses.get(device)
      if (press?.kind === action.kind && press.op === null) {
        press.op = action.op
        byOp.set(action.op, press)
      }
    })
    device.tabs.push(tab)
    keepSendingUnsent(tab.deps)
    if (!editing) return

    const screen: Screen = { tab, editor: null!, composing: false, typed: null, lastText: null, choosing: false, state: '', deciding: null }
    screen.editor = new Editor(ID, tab.deps, (view) => {
      if (!tab.alive) return
      if (screen.composing && view.text !== screen.typed) violate('text-changed-while-composing', device.name)
      if (view.text !== null) screen.lastText = view.text
      const state = screenState(view)
      if (state !== screen.state) count(`device: ${state}`)
      screen.state = state
      if (view.choice && !screen.choosing) count('choice shown')
      screen.choosing = view.choice !== null
      if (view.choice && mode === 'separate-places') violate('needless-choice', device.name)
    })
    screen.editor.opened.catch((error: unknown) => violate('open-failed', String(error)))
    screens.set(tab, screen)
    log(`${device.name}: open tab`)
  }

  const isOnDisk = (token: Token) => {
    const saved = token.tab.device.disk.get(ID)
    token.safe ||= [saved?.text, saved?.local].some((text) => text?.includes(token.text))
    return token.safe
  }

  const killTab = (tab: Tab, why: string) => {
    log(`${tab.device.name}: ${why}`)
    tab.kill()
    screens.delete(tab)
    for (const token of live.values()) {
      if (token.tab !== tab || isOnDisk(token)) continue
      const couldBeSaved = clock.now - token.typedAt >= 1000 && !tab.device.wasFullSince(token.typedAt)
      if (!couldBeSaved) live.delete(token.text)
    }
  }

  const closeTab = async (tab: Tab) => {
    const screen = screens.get(tab)
    if (screen?.composing) endComposition(screen)
    let closed = (screen ? null : true) as boolean | null
    void screen?.editor.close().then((result) => (closed = result))
    for (let waited = 0; closed === null && waited < 20_000; waited += 200) await clock.advance(200)

    if (closed === false) {
      count('close refused')
      if (screen!.editor.view.editable) return log(`${tab.device.name}: stays open`)
      violate('closed-after-refusing', tab.device.name)
    }
    if (closed) for (const token of live.values()) if (token.tab === tab) token.safe = true
    if (tab.alive) killTab(tab, 'close tab')
  }

  const editable = (device: Device) => [...screens.values()].find((s) => s.tab.device === device && s.editor.view.editable)

  const type = (screen: Screen, index: number) => {
    const { view } = screen.editor
    const text = view.text ?? (view.known ? (rng.chance(0.1) ? screen.lastText : null) : mode === 'new-article' ? ARTICLE : null)
    if (text === null) return
    const token = `«${index}${String.fromCharCode(97 + rng.int(26))}${sequence++}»`
    const lines = text.split('\n')
    const half = PARAGRAPHS / 2
    const slot = mode === 'separate-places' ? index * half + rng.int(half - 1) : rng.int(PARAGRAPHS)
    const at = lines.findIndex((line) => line.startsWith(`${slot}番 `))
    if (at < 0) return

    const how = rng.int(10)
    if (how < 3) {
      retire(tokensIn(lines[at]!))
      lines[at] = `${slot}番 ${token}`
    } else if (how < 8) lines[at] += token
    else lines.splice(at + 1, 0, '', `追記${token}`)
    if (how === 9 && index === 0) {
      const title = lines.findIndex((line) => line.startsWith('title: '))
      lines[title] = `title: 旅${sequence}`
    }

    live.set(token, { text: token, tab: screen.tab, typedAt: clock.now, safe: false })
    screen.typed = lines.join('\n')
    log(`${screen.tab.device.name}: type ${token}${screen.composing ? ' (composing)' : ''}`)
    screen.editor.input(screen.typed)
  }

  const endComposition = (screen: Screen) => {
    log(`${screen.tab.device.name}: composition ends`)
    screen.composing = false
    screen.editor.compositionEnd()
  }

  const press = (screen: Screen, kind: Press['kind']) => {
    const { text, ordering, choice } = screen.editor.view
    if (text === null || ordering || choice || screen.composing) return
    log(`${screen.tab.device.name}: press ${kind}`)
    count(`pressed ${kind}`)
    presses.set(screen.tab.device, { kind, text, op: null, accepted: false, committed: false })
    screen.editor.order(kind)
  }

  const editChoiceLine = (mine: string, theirs: string | null, token: string) => {
    const lines = mine.split('\n')
    const otherLines = theirs?.split('\n') ?? []
    const slots = lines.flatMap((line, i) => (/^\d+番 /.test(line) ? [i] : []))
    if (!slots.length) return `${mine}\n手直し${token}`
    const differing = theirs === null ? [] : slots.filter((i) => lines[i] !== otherLines[i])
    const at = rng.pick(differing.length ? differing : slots)
    lines[at] = rng.chance(0.5) ? `${lines[at]}手直し${token}` : `${lines[at]!.split(' ')[0]} 手直し${token}`
    return lines.join('\n')
  }

  const lookAtChoice = (screen: Screen) => {
    const { text: shownText, choice } = screen.editor.view
    const vanished = !choice && shownText !== null && mode !== 'separate-places' && server.chaos
    const seen = vanished ? { mine: shownText, theirs: `${shownText}\n消えた競合` } : choice
    if (!seen || screen.composing) return
    const both = seen.theirs === null ? seen.mine : `${seen.mine}\n${seen.theirs}`
    const added = `«h${sequence++}»`
    const editedMine = editChoiceLine(seen.mine, seen.theirs, added)
    const editedBoth = seen.theirs === null ? editedMine : `${editedMine}\n${seen.theirs}`
    const byHand = rng.pick([`${rng.pick([seen.mine, both])}\n手直し${added}`, editedMine, editedBoth])
    const text = vanished ? editedMine : rng.pick([seen.mine, seen.theirs, both, byHand])
    screen.deciding = { seen, text, added }
    log(`${screen.tab.device.name}: looks at a choice`)
  }

  const confirmChoice = (screen: Screen) => {
    const { deciding, tab, editor } = screen
    if (!deciding || screen.composing) return
    screen.deciding = null
    const { seen, text, added } = deciding
    const { text: current, choice } = editor.view
    const upToDate = choice?.mine === seen.mine && choice.theirs === seen.theirs
    const editedByHand = text !== null && text !== seen.mine && text !== seen.theirs

    const kept = new Set(tokensIn(text ?? ''))
    const dropped = upToDate ? [...tokensIn(seen.mine), ...tokensIn(seen.theirs ?? '')] : editedByHand ? tokensIn(seen.mine) : []
    retire(dropped.filter((token) => !kept.has(token)))
    if (kept.has(added)) live.set(added, { text: added, tab, typedAt: clock.now, safe: false })
    if (upToDate && seen.theirs === null && text !== null) restorers.add(tab.device)
    if (!upToDate) count(editedByHand ? 'hand-edited choice on an outdated screen' : 'choice on an outdated screen')

    const hadChoice = choice !== null
    log(`${tab.device.name}: confirms ${upToDate ? 'a choice' : 'an outdated choice'} ${[...kept].join('')}`)
    editor.choose(text, seen)
    if (!upToDate && editedByHand && !hadChoice && editor.view.choice?.theirs != null) count('local choice shown')
    if (editor.view.choiceOutdated === upToDate) violate('outdated-choice-not-told', `${tab.device.name} ${current === null ? 'deleted' : ''}`)
  }

  const checkNow = () => {
    for (const device of devices) {
      const open = [...screens.values()].filter((s) => s.tab.device === device && s.editor.view.editable)
      if (open.length > 1) violate('two-tabs-editing', device.name)
      for (const { tab, editor } of open) {
        const waiting = [...live.values()].some((t) => t.tab === tab && !retired.has(t.text) && !isOnDisk(t) && clock.now - t.typedAt >= 1000)
        if (waiting && !editor.view.storageFailed) violate('unsaved-without-notice', device.name)
      }
    }
  }

  if (mode !== 'new-article') server.main.write({ by: 'outsider', op: null, text: ARTICLE })
  devices.forEach((device) => openTab(device))
  await clock.advance(mode === 'separate-places' ? 60_000 : 3_000)

  const allowed = (m: Mode[]) => m.includes(mode)
  for (let step = 0; step < steps; step++) {
    const index = rng.int(2)
    const device = devices[index]!
    const screen = editable(device)
    const roll = rng.int(100)

    if (roll < 40) {
      if (screen) type(screen, index)
    } else if (roll < 46) {
      if (screen?.composing) endComposition(screen)
      else if (screen?.editor.view.text) {
        log(`${device.name}: composition starts`)
        screen.composing = true
        screen.typed = screen.editor.view.text
        screen.editor.compositionStart()
      }
    } else if (roll < 51) {
      device.online = !device.online
      log(`${device.name}: online=${device.online}`)
    } else if (roll < 55) {
      const tab = device.tabs.length ? rng.pick(device.tabs) : null
      if (tab && rng.chance(0.5)) await closeTab(tab)
      else if (tab) killTab(tab, 'tab crashes')
    } else if (roll < 58) {
      for (const tab of [...device.tabs]) killTab(tab, 'device restarts')
      openTab(device)
    } else if (roll < 65) {
      if (device.tabs.length < 3) openTab(device, rng.chance(0.85))
    } else if (roll < 69) {
      if (!allowed(['separate-places'])) {
        device.full = !device.full
        log(`${device.name}: full=${device.full}`)
      }
    } else if (roll < 72) {
      device.login = !device.login
      log(`${device.name}: login=${device.login}`)
    } else if (roll < 75) {
      server.main.limitedUntil = clock.now + rng.int(120_000)
      log('GitHub: rate limit starts')
    } else if (roll < 83) {
      if (screen) press(screen, 'publish')
    } else if (roll < 86) {
      if (screen && !allowed(['separate-places'])) press(screen, 'delete')
    } else if (roll < 88) {
      const toArticle = allowed(['outsider']) && rng.chance(0.6)
      const text = rng.chance(0.3) ? null : `${ARTICLE}\n外部${sequence++}`
      if (!toArticle) log('main: another file changes')
      server.main.write({ by: 'outsider', op: null, text }, toArticle)
    } else if (screen?.deciding) confirmChoice(screen)
    else if (screen) lookAtChoice(screen)

    await clock.advance(rng.pick([1, 20, 100, 300, 700, 1500, 4000, 12_000, 45_000]))
    checkNow()
  }

  log('--- faults end')
  server.chaos = false
  server.main.limitedUntil = 0
  for (const screen of screens.values()) {
    if (screen.composing) endComposition(screen)
    confirmChoice(screen)
  }
  for (const device of devices) {
    device.online = true
    device.login = true
    device.full = false
  }
  await clock.advance(5_000)
  for (const device of devices) {
    if (rng.chance(0.3)) {
      for (const tab of [...device.tabs]) await closeTab(tab)
      openTab(device, false)
    }
  }
  await clock.advance(400_000)
  for (const device of devices) {
    const saved = device.disk.get(ID)
    if (device.tabs.length && saved && hasUnsentWork(saved) && !choiceOf(saved)) violate('closed-tab-not-sent', device.name)
    if (!editable(device)) openTab(device)
  }
  await clock.advance(70_000)

  const shown = () =>
    devices.map((device) => {
      const screen = editable(device)
      if (!screen) violate('no-tab-can-edit', device.name)
      return screen!
    })
  const findLost = () => {
    const visible = shown()
      .flatMap(({ editor }) => [editor.view.text, editor.view.choice?.theirs])
      .concat(server.row()?.text)
      .join('\n')
    for (const { text } of live.values()) if (!retired.has(text) && !visible.includes(text)) violate('text-lost', text)
  }

  if (!violations.includes('no-tab-can-edit')) {
    findLost()
    for (let i = 0; i < 20 && shown().some((s) => s.editor.view.choice); i++) {
      const screen = shown().find((s) => s.editor.view.choice)!
      lookAtChoice(screen)
      confirmChoice(screen)
      await clock.advance(30_000)
    }
    findLost()

    const row = server.row()
    for (const { editor, tab } of shown()) {
      const { view } = editor
      if (view.text !== (row?.text ?? null)) violate('devices-differ', tab.device.name)
      if (view.choice || view.unsent || view.ordering || view.notOnDisk) violate('work-left', JSON.stringify({ ...view, text: '', choice: !!view.choice, disk: tab.device.disk.get(ID) }))
    }
    if (row?.job_op) violate('job-left', row.job_op)
    const expected = lastAccepted as Press | null
    if (mode !== 'outsider' && expected && (server.main.file?.text ?? null) !== (expected.kind === 'publish' ? expected.text : null)) {
      violate('main-differs-from-last-order', expected.kind)
    }
  }

  for (const tab of devices.flatMap((device) => [...device.tabs])) tab.kill()
  server.close()
  return { seed, mode, violations, seen, digest: digest.digest('hex').slice(0, 16) }
}
