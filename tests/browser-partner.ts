// 予約サイトとは別のオリジンのページで動かすスクリプト（tests/browser.ts から配信）。
// CORS を判定するのはブラウザなので、許可と拒否の両方を実ブラウザで確かめる。
import type { ClinicInfo, CreatedBooking, Slot } from '../src/shared/types.ts'

const api = new URL(import.meta.url).searchParams.get('api') ?? ''

type Reply<T> = { status: number; headers: Headers; data: T | null }

async function call<T>(path: string, init: RequestInit = {}): Promise<Reply<T>> {
  try {
    const res = await fetch(api + path, init)
    return { status: res.status, headers: res.headers, data: (await res.json()) as T }
  } catch {
    // ブラウザが応答を読ませなかった。
    return { status: 0, headers: new Headers(), data: null }
  }
}

const post = <T>(path: string, data: object, headers: Record<string, string> = {}) =>
  call<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(data),
  })

async function run() {
  const clinic = await call<ClinicInfo>('/api/clinic')
  const service = clinic.data?.services[0]
  const date = clinic.data?.days.slice(1).find((d) => d.open)?.date
  const slots = await call<Slot[]>(`/api/slots?date=${date}&serviceId=${service?.id}`)
  const time = slots.data?.find((s) => s.available)?.time
  const body = {
    date,
    time,
    serviceId: service?.id,
    quote: service?.quote,
    customerName: '外部 サイト',
    customerContact: 'partner@example.com',
  }
  const key = { 'Idempotency-Key': crypto.randomUUID() }
  const created = await post<CreatedBooking>('/api/bookings', body, key)
  const replayed = await post('/api/bookings', body, key)
  const invalid = await post<{ code: string }>('/api/bookings', {})
  const cancelled = await post('/api/bookings/cancel', { cancelToken: created.data?.cancelToken })
  const mcp = await post('/api/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const admin = await call(`/api/admin/bookings?date=${date}`, {
    headers: { Authorization: 'Bearer browser-test-admin-token-1234' },
  })
  return {
    clinic: clinic.status,
    slots: slots.status,
    created: created.status,
    replayed: [replayed.status, replayed.headers.get('Idempotent-Replayed')],
    invalid: [invalid.status, invalid.data?.code],
    cancelled: cancelled.status,
    mcp: mcp.status,
    admin: admin.status,
  }
}

await fetch('/test/result', { method: 'POST', body: JSON.stringify(await run()) })
