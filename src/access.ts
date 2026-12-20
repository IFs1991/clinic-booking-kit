// 講師用の発行鍵はWorkerのSecretで管理し、席ごとの認証情報だけを配る。
export type Workshop = { key: string; seats: number; expiresAt: string; disabled: number[] }
export type Seat = { name: string; workspace: string }
const encode = (s: string) => new TextEncoder().encode(s)

export function readWorkshop(raw: string | undefined): Workshop | null {
  try {
    const c: Workshop = JSON.parse(raw || '')
    if (
      typeof c.key !== 'string' ||
      !/^[0-9a-f]{64}$/.test(c.key) ||
      !Number.isSafeInteger(c.seats) ||
      c.seats < 1 ||
      typeof c.expiresAt !== 'string' ||
      new Date(c.expiresAt).toISOString() !== c.expiresAt ||
      !Array.isArray(c.disabled) ||
      !c.disabled.every((n) => Number.isSafeInteger(n) && n > 0 && n <= c.seats)
    )
      return null
    return c
  } catch {
    return null
  }
}

export const seatName = (n: number) => 'seat' + String(n).padStart(3, '0')
export const credentialMessage = (name: string, end: string) =>
  'clinic/login/v1/' + end + '/' + name

export async function identify(header: string | null, workshop: Workshop): Promise<Seat | null> {
  if (!header || header.length > 160 || !/^Basic [a-zA-Z0-9+/]+=*$/i.test(header)) return null
  let credentials: string
  try {
    credentials = atob(header.slice(6))
  } catch {
    return null
  }
  const pair = /^(seat([0-9]{3,16})):([a-zA-Z0-9_-]{43})$/.exec(credentials)
  if (!pair) return null
  const [, name, digits, pass] = pair
  const seat = Number(digits)
  if (
    seat < 1 ||
    seat > workshop.seats ||
    name !== seatName(seat) ||
    workshop.disabled.includes(seat)
  )
    return null
  const key = await crypto.subtle.importKey(
    'raw',
    encode(workshop.key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify', 'sign'],
  )
  const signature = Uint8Array.from(atob(pass.replace(/-/g, '+').replace(/_/g, '/') + '='), (ch) =>
    ch.charCodeAt(0),
  )
  if (
    !(await crypto.subtle.verify(
      'HMAC',
      key,
      signature,
      encode(credentialMessage(name, workshop.expiresAt)),
    ))
  )
    return null
  // 認証の署名と台帳IDは別の用途。API入力から台帳IDを受け取らない。
  const bytes = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, encode('clinic/ledger/v1/' + name)),
  )
  bytes[6] = (bytes[6] & 0x0f) | 0x80
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('')
  return {
    name,
    workspace: [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join('-'),
  }
}
