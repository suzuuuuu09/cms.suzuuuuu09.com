import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Chromium, findChromium, type Page } from './chromium.ts'
import { SECRETS, startCloud } from './cloud.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const chromium = findChromium()
const skip = chromium ? false : 'Chromium was not found. Set CHROMIUM to its path.'
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let cloud: Awaited<ReturnType<typeof startCloud>>
let browser: Chromium
let origin = ''
let profile = ''
let article = ''
let count = 0
let online = true

const server = createServer(async (request, response) => {
  const path = request.url ?? '/'
  if (!path.startsWith('/api/')) {
    const script = /^\/src\/(client|shared)\/[a-z]+\.ts$/.test(path)
    response.writeHead(200, { 'content-type': script ? 'text/javascript' : 'text/html' })
    response.end(script ? stripTypeScriptTypes(readFileSync(`${root}${path}`, 'utf8')) : readFileSync(`${root}test/page.html`))
    return
  }
  if (!online) return void request.destroy()

  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  const headers = { cookie: request.headers.cookie ?? '', origin: request.headers.origin ?? '', 'content-type': 'application/json' }
  const reply = await cloud.worker.dispatchFetch(`${origin}${path}`, { method: request.method ?? 'GET', headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) })
  const cookie = reply.headers.get('set-cookie')
  response.writeHead(reply.status, { 'content-type': 'application/json', ...(cookie ? { 'set-cookie': cookie } : {}) })
  response.end(await reply.text())
})

const openPage = (context?: string) => browser.open(origin, context)
const logIn = (page: Page) => page.run(`login(${JSON.stringify(SECRETS.PASSPHRASE)})`)
const edit = async (page: Page) => {
  await page.run(`edit('${article}')`)
}
const editable = "!document.querySelector('textarea').disabled"

before(async () => {
  if (!chromium) return
  cloud = await startCloud()
  server.listen(0, 'localhost')
  await once(server, 'listening')
  origin = `http://localhost:${(server.address() as AddressInfo).port}`
  profile = mkdtempSync(`${root}.browser-`)
  browser = await Chromium.launch(chromium, profile)
})
after(async () => {
  if (!chromium) return
  await browser.kill()
  server.closeAllConnections()
  server.close()
  await cloud.worker.dispose()
  rmSync(profile, { recursive: true, force: true })
})
beforeEach(() => {
  online = true
  article = `article-${count++}`
})

test('text typed one second before the browser is killed is there after a restart', { skip }, async () => {
  online = false
  for (let round = 1; round <= 5; round++) {
    article = `article-${count++}`
    const page = await openPage()
    await edit(page)
    await page.until(editable)
    await page.type(`落ちる直前の文字${round}`)
    await wait(1000)
    await browser.kill()

    browser = await Chromium.launch(chromium!, profile)
    const again = await openPage()
    await edit(again)
    await again.until(editable)
    assert.equal(await again.text(), `落ちる直前の文字${round}`)
  }
})

test('only one tab can edit, and another takes over when it crashes', { skip }, async () => {
  const first = await openPage()
  await edit(first)
  await first.until(editable)
  await first.type('一つ目のタブ')
  await first.until('!editor.view.notOnDisk')

  const second = await openPage()
  await edit(second)
  await wait(500)
  assert.equal(await second.run(editable), false)

  await first.crash()
  await second.until(editable)
  assert.equal(await second.text(), '一つ目のタブ')
})

test('two devices reach the same text without any user action, also after being offline', { skip }, async () => {
  const phone = await openPage(await browser.newProfile())
  const pc = await openPage(await browser.newProfile())
  for (const page of [phone, pc]) await logIn(page)
  await edit(phone)
  await phone.until(editable)
  await phone.type('一行目\n\n二行目')
  await phone.until('!editor.view.unsent')
  await edit(pc)
  await pc.until("editor.view.text === '一行目\\n\\n二行目'")

  online = false
  await phone.type('（スマホ）')
  await pc.run("(() => { const area = document.querySelector('textarea'); area.value = area.value.replace('一行目', '一行目（PC）'); area.dispatchEvent(new Event('input')) })()")
  await wait(1500)
  online = true

  const expected = '一行目（PC）\n\n二行目（スマホ）'
  for (const page of [phone, pc]) await page.until(`document.querySelector('textarea').value === ${JSON.stringify(expected)} && !editor.view.unsent`, 30_000)
})

test('text does not change during Japanese conversion, and is merged afterwards', { skip }, async () => {
  const phone = await openPage(await browser.newProfile())
  const pc = await openPage(await browser.newProfile())
  for (const page of [phone, pc]) await logIn(page)
  await edit(phone)
  await phone.until(editable)
  await phone.type('一行目\n\n')
  await phone.until('!editor.view.unsent')
  await edit(pc)
  await pc.until("editor.view.text === '一行目\\n\\n'")

  await pc.run("(() => { const area = document.querySelector('textarea'); area.focus(); area.setSelectionRange(area.value.length, area.value.length) })()")
  await pc.send('Input.imeSetComposition', { text: 'にほんご', selectionStart: 4, selectionEnd: 4 })
  assert.equal(await pc.text(), '一行目\n\nにほんご')

  await phone.run("(() => { const area = document.querySelector('textarea'); area.value = area.value.replace('一行目', '一行目を変更'); area.dispatchEvent(new Event('input')) })()")
  await phone.until('!editor.view.unsent')
  await wait(6_000)
  assert.equal(await pc.text(), '一行目\n\nにほんご')

  await pc.send('Input.insertText', { text: '日本語' })
  for (const page of [phone, pc]) await page.until("document.querySelector('textarea').value === '一行目を変更\\n\\n日本語'", 20_000)
})

const canMountSmallDisk = spawnSync('unshare', ['-rm', 'true']).status === 0

test('a full device is reported at once, keeps the text on screen, and saves when there is room', { skip: skip || (!canMountSmallDisk && 'unshare is not available') }, async () => {
  online = false
  const smallProfile = mkdtempSync(`${root}.browser-`)
  const small = await Chromium.launch(chromium!, smallProfile, '60m')
  try {
    const page = await small.open(origin)
    await edit(page)
    await page.until(editable)
    await page.type('入る分')
    await page.until('!editor.view.notOnDisk')

    const reason = await page.run<string>(`new Promise((resolve) => {
      const opening = indexedDB.open('filler', 1)
      opening.onupgradeneeded = () => opening.result.createObjectStore('filler', { autoIncrement: true })
      opening.onsuccess = () => {
        window.filler = opening.result
        const fill = (size) => {
          const transaction = filler.transaction('filler', 'readwrite', { durability: 'strict' })
          for (let i = 0; i < size; i++) transaction.objectStore('filler').add(crypto.getRandomValues(new Uint8Array(65_536)))
          transaction.oncomplete = () => fill(size)
          transaction.onabort = () => (size > 1 ? fill(size / 4) : resolve(transaction.error.name))
        }
        fill(16)
      }
    })`)
    assert.equal(reason, 'QuotaExceededError')

    const long = Array.from({ length: 1_000_000 }, () => String.fromCharCode(0x4e00 + randomInt(20_000))).join('')
    await page.type(long)
    await page.until('editor.view.storageFailed', 1_500)
    assert.ok((await page.text()) === `入る分${long}`)

    await page.run("filler.close(), new Promise((resolve) => (indexedDB.deleteDatabase('filler').onsuccess = resolve))")
    await page.until('!editor.view.storageFailed && !editor.view.notOnDisk')
    assert.ok((await page.text()) === `入る分${long}`)
  } finally {
    await small.kill()
    rmSync(smallProfile, { recursive: true, force: true })
  }
})

test('an expired login keeps the text, and sending resumes after the next login', { skip }, async () => {
  const page = await openPage(await browser.newProfile())
  await edit(page)
  await page.until(editable)
  await page.type('ログイン切れの間の文字')
  await page.until("editor.view.problem === 'login' && !editor.view.notOnDisk")
  await logIn(page)
  await page.until('!editor.view.unsent', 20_000)
  const row = await cloud.database.prepare('SELECT text FROM articles WHERE id = ?').bind(article).first<{ text: string }>()
  assert.equal(row?.text, 'ログイン切れの間の文字')
  assert.equal(await page.run('document.cookie'), '')
})
