import type { ArticleList, Snapshot } from '../shared/protocol.ts'
import { TransportError, keepSendingUnsent, type EditorDeps, type Storage } from './editor.ts'
import type { SavedArticle } from './state.ts'

const REQUEST_TIMEOUT_MS = 15_000
const ARTICLES = 'articles'
const SETTINGS = 'settings'

const settled = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

function openDatabase(name: string): Promise<IDBDatabase> {
  const request = indexedDB.open(name, 1)
  request.onupgradeneeded = () => {
    request.result.createObjectStore(ARTICLES)
    request.result.createObjectStore(SETTINGS)
  }
  return settled(request)
}

function put(database: IDBDatabase, store: string, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(store, 'readwrite', { durability: 'strict' })
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
    transaction.objectStore(store).put(value, key)
  })
}

const get = (database: IDBDatabase, store: string, key: string): Promise<unknown> =>
  settled(database.transaction(store).objectStore(store).get(key))

function createStorage(database: IDBDatabase): Storage {
  return {
    read: async (id) => ((await get(database, ARTICLES, id)) as SavedArticle | undefined) ?? null,
    write: (id, state) => put(database, ARTICLES, id, state),
    ids: async () => (await settled(database.transaction(ARTICLES).objectStore(ARTICLES).getAllKeys())).map(String),
  }
}

async function deviceId(database: IDBDatabase): Promise<string> {
  return navigator.locks.request('article-sync:device', async () => {
    const saved = await get(database, SETTINGS, 'device')
    if (typeof saved === 'string') return saved

    const created = crypto.randomUUID()
    await put(database, SETTINGS, 'device', created).catch(() => {})
    return created
  })
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? null : JSON.stringify(body),
    credentials: 'same-origin',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (response.ok) return response.json() as Promise<T>
  if (response.status === 401) throw new TransportError('login')
  throw new TransportError(response.status === 400 || response.status === 413 ? 'rejected' : 'unreachable')
}

export const login = (passphrase: string) => request<object>('/api/login', { passphrase })
export const listArticles = () => request<ArticleList>('/api/articles')

/** Connects editors to this browser. Also keeps sending what closed tabs could not send. */
export async function connectBrowser(databaseName = 'article-sync'): Promise<EditorDeps> {
  const database = await openDatabase(databaseName)
  void navigator.storage.persist()

  const deps: EditorDeps = {
    device: await deviceId(database),
    storage: createStorage(database),
    transport: { sync: (id, body) => request<Snapshot>(`/api/articles/${id}/sync`, body) },
    locks: {
      request: async (name, options, held) => {
        await navigator.locks.request(name, options, held)
      },
    },
    after: (ms, run) => {
      const timer = setTimeout(run, ms)
      return () => clearTimeout(timer)
    },
    newId: () => crypto.randomUUID(),
  }
  keepSendingUnsent(deps)
  return deps
}
