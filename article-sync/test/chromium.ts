import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'

type Message = { id?: number; method?: string; sessionId?: string; params?: unknown; result?: unknown; error?: { message: string } }

export function findChromium(): string | null {
  if (process.env.CHROMIUM) return process.env.CHROMIUM
  const cache = `${homedir()}/.cache/ms-playwright`
  if (!existsSync(cache)) return null
  const folder = readdirSync(cache).find((name) => name.startsWith('chromium_headless_shell-'))
  const path = `${cache}/${folder}/chrome-headless-shell-linux64/chrome-headless-shell`
  return folder && existsSync(path) ? path : null
}

export class Chromium {
  readonly #process: ChildProcess
  readonly #socket: WebSocket
  readonly #waiting = new Map<number, PromiseWithResolvers<unknown>>()
  #ids = 0

  private constructor(process: ChildProcess, socket: WebSocket) {
    this.#process = process
    this.#socket = socket
    socket.addEventListener('message', ({ data }) => {
      const { id, result, error } = JSON.parse(String(data)) as Message
      if (id === undefined) return
      const waiting = this.#waiting.get(id)
      this.#waiting.delete(id)
      if (error) waiting?.reject(new Error(error.message))
      else waiting?.resolve(result)
    })
  }

  /** With `diskSize`, the profile lives on a disk of that size, which disappears with the browser. */
  static async launch(path: string, profile: string, diskSize?: string): Promise<Chromium> {
    const command = [path, '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank']
    const onSmallDisk = ['unshare', '-rm', 'sh', '-c', `mount -t tmpfs -o size=${diskSize} tmpfs "$0" && exec "$@"`, profile, ...command, '--no-sandbox']
    const [program, ...args] = diskSize ? onSmallDisk : command
    const child = spawn(program!, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
    let output = ''
    const address = await new Promise<string>((resolve, reject) => {
      child.stderr!.on('data', (chunk) => {
        output += chunk
        const found = /ws:\/\/\S+/.exec(output)
        if (found) resolve(found[0])
      })
      child.on('exit', () => reject(new Error(`Chromium did not start: ${output}`)))
    })
    const socket = new WebSocket(address)
    await once(socket, 'open')
    return new Chromium(child, socket)
  }

  send<T>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = ++this.#ids
    const waiting = Promise.withResolvers<unknown>()
    this.#waiting.set(id, waiting)
    this.#socket.send(JSON.stringify({ id, method, params, sessionId }))
    return waiting.promise as Promise<T>
  }

  async open(url: string, context?: string): Promise<Page> {
    const { targetId } = await this.send<{ targetId: string }>('Target.createTarget', { url, browserContextId: context })
    const { sessionId } = await this.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
    const page = new Page(this, sessionId)
    await page.until('window.ready === true')
    return page
  }

  async newProfile(): Promise<string> {
    return (await this.send<{ browserContextId: string }>('Target.createBrowserContext')).browserContextId
  }

  async rendererTimes(): Promise<Map<number, number>> {
    const { processInfo } = await this.send<{ processInfo: { type: string; id: number; cpuTime: number }[] }>('SystemInfo.getProcessInfo')
    return new Map(processInfo.filter(({ type }) => type === 'renderer').map(({ id, cpuTime }) => [id, cpuTime]))
  }

  /** Ends the browser the way a power cut would: no page gets to run any code. */
  async kill() {
    const exited = once(this.#process, 'exit')
    process.kill(-this.#process.pid!, 'SIGKILL')
    await exited
  }
}

export class Page {
  readonly #browser: Chromium
  readonly #session: string

  constructor(browser: Chromium, session: string) {
    this.#browser = browser
    this.#session = session
  }

  send<T>(method: string, params: object = {}) {
    return this.#browser.send<T>(method, params, this.#session)
  }

  async run<T>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await this.send<{ result: { value: T }; exceptionDetails?: { exception?: { description?: string } } }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'page error')
    return result.value
  }

  async until(condition: string, ms = 10_000) {
    const deadline = Date.now() + ms
    while (!(await this.run<boolean>(`Boolean(${condition})`))) {
      if (Date.now() > deadline) throw new Error(`timed out: ${condition}\n${await this.run<string>("JSON.stringify({ ...window.editor?.view, text: window.editor?.view.text?.slice(0, 100) })")}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  text = () => this.run<string>("document.querySelector('textarea').value")

  async type(text: string) {
    await this.run("(() => { const area = document.querySelector('textarea'); area.focus(); area.setSelectionRange(area.value.length, area.value.length) })()")
    await this.send('Input.insertText', { text })
  }

  /** Kills the operating system process behind this tab. */
  async crash() {
    const before = await this.#browser.rendererTimes()
    await this.run('{ const end = performance.now() + 500; while (performance.now() < end); }')
    const used = [...(await this.#browser.rendererTimes())].map(([id, time]) => ({ id, time: time - (before.get(id) ?? 0) }))
    const busiest = used.reduce((a, b) => (a.time > b.time ? a : b))
    process.kill(busiest.id, 'SIGKILL')
  }
}
