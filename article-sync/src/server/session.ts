const COOKIE = '__Host-session'
const LIFETIME_MS = 30 * 24 * 60 * 60 * 1000

const encode = (text: string) => new TextEncoder().encode(text)
const keyOf = (secret: string) => crypto.subtle.importKey('raw', encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
const toHex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
const fromHex = (hex: string) => new Uint8Array((hex.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)))

export async function isPassphrase(given: string, expected: string): Promise<boolean> {
  const key = await keyOf(expected)
  return crypto.subtle.verify('HMAC', key, await crypto.subtle.sign('HMAC', key, encode(expected)), encode(given))
}

export async function sessionCookie(secret: string, now: number): Promise<string> {
  const expires = String(now + LIFETIME_MS)
  const signature = toHex(await crypto.subtle.sign('HMAC', await keyOf(secret), encode(expires)))
  return `${COOKIE}=${expires}.${signature}; Path=/; Max-Age=${LIFETIME_MS / 1000}; HttpOnly; Secure; SameSite=Strict`
}

export async function hasSession(request: Request, secret: string, now: number): Promise<boolean> {
  const cookies = (request.headers.get('cookie') ?? '').split(/;\s*/)
  const value = cookies.find((cookie) => cookie.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1)
  const [expires, signature] = (value ?? '').split('.')
  if (!expires || !signature || !(Number(expires) > now)) return false
  return crypto.subtle.verify('HMAC', await keyOf(secret), fromHex(signature), encode(expires))
}
