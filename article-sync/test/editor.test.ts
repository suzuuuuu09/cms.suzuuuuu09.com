import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { Editor } from '../src/client/editor.ts'
import { choiceOf, choose, input, openState, receive } from '../src/client/state.ts'
import { Clock, Device, ID, Server, Tab, createRng } from './world.ts'

const MINUTE = 60_000
const open: { server: Server; tabs: Tab[] }[] = []

async function setup() {
  const rng = createRng(1)
  const clock = new Clock()
  const server = new Server(rng, clock)
  server.chaos = false
  let ids = 0
  const world = { server, tabs: [] as Tab[] }
  open.push(world)

  const start = async (name: string) => {
    const device = new Device(name, clock)
    const tab = new Tab(device, server, rng, clock, () => `op${ids++}`, () => {})
    world.tabs.push(tab)
    const editor = new Editor(ID, tab.deps)
    await clock.advance(MINUTE)
    return { device, editor }
  }
  const finish = async <T>(work: Promise<T>): Promise<T> => {
    await clock.advance(MINUTE)
    return Promise.race([work, Promise.reject(new Error('still waiting after a minute'))])
  }

  const phone = await start('phone')
  const pc = await start('pc')
  return { server, clock, phone, pc, finish }
}

afterEach(() => {
  for (const { server, tabs } of open.splice(0)) {
    for (const tab of tabs) tab.kill()
    server.close()
  }
})

async function showConflict() {
  const world = await setup()
  const { phone, pc, clock } = world
  phone.editor.input('見出し\n\n本文')
  await clock.advance(MINUTE)
  pc.device.online = false
  pc.editor.input('見出し\n\nPCの本文')
  phone.editor.input('見出し\n\nスマホの本文')
  await clock.advance(MINUTE)
  pc.device.online = true
  await clock.advance(MINUTE)

  const seen = pc.editor.view.choice
  assert.ok(seen)
  assert.equal(seen.theirs, '見出し\n\nスマホの本文')
  return { ...world, seen }
}

test('a choice made on an outdated screen does not erase a newer edit, and keeps the hand-edited text', async () => {
  const { server, phone, pc, clock, seen } = await showConflict()
  phone.editor.input('見出し\n\nスマホの本文\n\nあとから届いた編集')
  await clock.advance(MINUTE)

  pc.editor.choose('見出し\n\n手で合わせた本文', seen)
  await clock.advance(MINUTE)

  assert.equal(server.row()?.text, '見出し\n\nスマホの本文\n\nあとから届いた編集')
  assert.deepEqual(pc.editor.view.choice, { mine: '見出し\n\n手で合わせた本文', theirs: '見出し\n\nスマホの本文\n\nあとから届いた編集' })
  assert.equal(pc.editor.view.choiceOutdated, true)

  pc.editor.choose('見出し\n\n両方を見た本文', pc.editor.view.choice!)
  await clock.advance(MINUTE)
  assert.equal(pc.editor.view.choiceOutdated, false)
  for (const { editor } of [phone, pc]) assert.equal(editor.view.text, '見出し\n\n両方を見た本文')
})

test('taking an outdated version of the other side keeps our own text and asks again', async () => {
  const { phone, pc, clock, seen } = await showConflict()
  phone.editor.input('見出し\n\n新しいスマホの本文')
  await clock.advance(MINUTE)
  pc.editor.choose(seen.theirs, seen)
  assert.deepEqual(pc.editor.view.choice, { mine: '見出し\n\nPCの本文', theirs: '見出し\n\n新しいスマホの本文' })
})

test('a hand-edited text survives when the conflict disappeared meanwhile', async () => {
  const { server, phone, pc, clock, seen } = await showConflict()
  phone.editor.input('新しい見出し\n\n本文')
  await clock.advance(MINUTE)
  assert.equal(pc.editor.view.choice, null)

  pc.editor.choose('見出し\n\n手で合わせた本文', seen)
  await clock.advance(MINUTE)
  assert.equal(server.row()?.text, '新しい見出し\n\n手で合わせた本文')
})

test('a choice about a file changed on GitHub does not erase an edit that arrived meanwhile', async () => {
  const { server, phone, pc, clock } = await setup()
  phone.editor.input('見出し\n\n本文')
  await clock.advance(MINUTE)
  phone.editor.order('publish')
  await clock.advance(MINUTE)
  server.main.write({ by: 'outsider', op: null, text: '見出し\n\n外部の本文' })
  phone.editor.input('見出し\n\n本文を直した')
  await clock.advance(MINUTE)
  phone.editor.order('publish')
  await clock.advance(MINUTE)
  const seen = pc.editor.view.choice
  assert.equal(seen?.theirs, '見出し\n\n外部の本文')

  phone.editor.input('別端末の見出し\n\n本文を直した')
  await clock.advance(MINUTE)
  pc.editor.choose('見出し\n\n手で合わせた本文', seen)
  await clock.advance(MINUTE)

  assert.deepEqual(pc.editor.view.choice, { mine: '別端末の見出し\n\n手で合わせた本文', theirs: '見出し\n\n外部の本文' })
  assert.equal(pc.editor.view.choiceOutdated, true)
})

test('closing on a full device sends the text first', async () => {
  const { server, pc, finish } = await setup()
  pc.device.full = true
  pc.editor.input('閉じる直前の文字')
  const closed = await finish(pc.editor.close())
  assert.equal(server.row()?.text, '閉じる直前の文字')
  assert.equal(closed, true)
  assert.equal(pc.editor.view.editable, false)
})

test('closing is refused while the text can be kept neither on the device nor on the server', async () => {
  const { server, pc, finish } = await setup()
  pc.device.full = true
  pc.device.online = false
  pc.editor.input('どこにも残せない文字')
  const closed = await finish(pc.editor.close())
  assert.equal(pc.editor.view.editable, true)
  assert.equal(closed, false)
  assert.equal(pc.editor.view.text, 'どこにも残せない文字')

  pc.device.online = true
  assert.equal(await finish(pc.editor.close()), true)
  assert.equal(server.row()?.text, 'どこにも残せない文字')
})

test('every device is told when a publish was dropped because the article was deleted on GitHub', async () => {
  const { server, phone, pc, clock } = await setup()
  const published = () => server.main.file?.text ?? null
  phone.editor.input('一版')
  await clock.advance(MINUTE)
  phone.editor.order('publish')
  await clock.advance(MINUTE)
  assert.ok(!phone.editor.view.refusal)

  server.main.write({ by: 'outsider', op: null, text: null })
  phone.editor.input('二版')
  phone.editor.order('publish')
  await clock.advance(MINUTE)
  assert.equal(published(), null)
  for (const { editor } of [phone, pc]) {
    assert.equal(editor.view.refusal, 'deleted-on-main')
    assert.equal(editor.view.live, false)
    assert.equal(editor.view.text, '二版')
  }

  phone.editor.order('publish')
  await clock.advance(MINUTE)
  assert.equal(published(), '二版')
  for (const { editor } of [phone, pc]) assert.equal(editor.view.refusal, null)
})

test('the user is told when a delete was dropped because the article was changed on GitHub', async () => {
  const { server, phone, clock } = await setup()
  phone.editor.input('一版')
  await clock.advance(MINUTE)
  phone.editor.order('publish')
  await clock.advance(MINUTE)
  server.main.write({ by: 'outsider', op: null, text: '外部の版' })
  phone.editor.order('delete')
  await clock.advance(MINUTE)
  assert.equal(server.main.file?.text, '外部の版')
  assert.equal(phone.editor.view.text, '外部の版')
  assert.equal(phone.editor.view.refusal, 'changed-on-main')
})

async function reproduceUnmergeableOutdatedHandEdit() {
  const world = await setup()
  const { phone, pc, clock } = world
  phone.editor.input('x\nz')
  await clock.advance(MINUTE)
  pc.device.online = false
  pc.editor.input('xPC\nz')
  phone.editor.input('xPHONE\nz1')
  await clock.advance(MINUTE)
  pc.device.online = true
  await clock.advance(MINUTE)

  const seen = pc.editor.view.choice
  assert.deepEqual(seen, { mine: 'xPC\nz', theirs: 'xPHONE\nz1' })

  phone.editor.input('x\nz2')
  await clock.advance(MINUTE)
  assert.equal(pc.editor.view.choice, null)
  assert.equal(pc.editor.view.text, 'xPC\nz2')

  pc.editor.choose('xPC+xPHONE\nz1', seen)
  await clock.advance(MINUTE)
  return world
}

for (const pick of ['mine', 'theirs'] as const) {
  test(`an unmergeable outdated hand edit asks to choose instead of concatenating (${pick})`, async () => {
    const { server, phone, pc, clock } = await reproduceUnmergeableOutdatedHandEdit()
    assert.equal(server.row()?.text, 'xPC\nz2')
    assert.deepEqual(pc.editor.view.choice, { mine: 'xPC+xPHONE\nz1', theirs: 'xPC\nz2' })
    assert.equal(pc.editor.view.choiceOutdated, true)

    const chosen = pc.editor.view.choice![pick]
    pc.editor.choose(chosen, pc.editor.view.choice!)
    await clock.advance(MINUTE)
    assert.equal(pc.editor.view.choice, null)
    assert.equal(server.row()?.text, chosen)
    for (const { editor } of [phone, pc]) assert.equal(editor.view.text, chosen)
  })
}

test('input and order clear choiceOutdated', async () => {
  const { phone, pc, clock, seen } = await showConflict()
  phone.editor.input('見出し\n\n新しいスマホの本文')
  await clock.advance(MINUTE)
  pc.editor.choose(seen.theirs, seen)
  assert.equal(pc.editor.view.choiceOutdated, true)
  pc.editor.input('見出し\n\n入力し直した本文')
  assert.equal(pc.editor.view.choiceOutdated, false)

  const current = pc.editor.view.choice!
  phone.editor.input('見出し\n\nさらに新しい本文')
  await clock.advance(MINUTE)
  pc.editor.choose(current.theirs, current)
  assert.equal(pc.editor.view.choiceOutdated, true)
  pc.editor.order('publish')
  assert.equal(pc.editor.view.choiceOutdated, false)
})

test('changed-on-main refusal clears when the choice is settled, not on a normal edit', async () => {
  const { server, phone, pc, clock } = await setup()
  phone.editor.input('一版')
  await clock.advance(MINUTE)
  phone.editor.order('publish')
  await clock.advance(MINUTE)
  server.main.write({ by: 'outsider', op: null, text: '外部の版' })
  phone.editor.input('二版')
  await clock.advance(MINUTE)
  phone.editor.order('publish')
  await clock.advance(MINUTE)
  assert.equal(phone.editor.view.refusal, 'changed-on-main')
  assert.equal(pc.editor.view.refusal, 'changed-on-main')

  phone.editor.input('二版の続き')
  await clock.advance(MINUTE)
  assert.equal(pc.editor.view.refusal, 'changed-on-main')

  const seen = phone.editor.view.choice!
  phone.editor.choose(seen.mine, seen)
  await clock.advance(MINUTE)
  for (const { editor } of [phone, pc]) assert.equal(editor.view.refusal, null)
})

test('a reply to an operation from before a crash does not settle a choice made after it', () => {
  const unknown = { base: { rev: 1, text: 'x\nz' }, lastOp: null, ancestor: null, sending: null, order: null, theirs: null, local: null, foreign: null, settle: null }
  const typed = input(openState({ ...unknown, text: 'x\nz', savedAs: 'saved' }), '再起動後の文字\nz')
  const waiting = choose(typed, '手直し\nz', { mine: 'x\nz', theirs: 'もうない競合' }).state
  const both = { mine: '手直し\nz', theirs: '再起動後の文字\nz' }
  assert.deepEqual(choiceOf(waiting), both)

  const snapshot = { rev: 2, text: 'x\nz1', lastOp: 'saved_1', live: false, job: null, foreign: null, refusal: null }
  assert.deepEqual(choiceOf(receive(waiting, snapshot).state), both)
})
