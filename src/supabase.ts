import type { Env } from '../cloudflare.config.ts'
import { BookingError, isDate, type Booking, type scheduleFor } from './booking.ts'

export type Send = (url: string, init: RequestInit) => Promise<Response>
type NewBooking = ReturnType<ReturnType<typeof scheduleFor>['prepare']>
type Keys = Pick<Env, 'SUPABASE_URL' | 'SUPABASE_SECRET_KEY'>
type Params = {
  clinic_list: { p_date: string, p_active_only: boolean }
  clinic_book: {
    p_date: string, p_start_time: string, p_end_time: string,
    p_service_id: string, p_service_name: string, p_price: number
  }
  clinic_cancel: { p_id: string }
}
const unavailable = () => new BookingError(502, '予約台帳と通信できません。台帳を確認してから再度お試しください。')
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d:00$/
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function toBooking(row: unknown, workspace: string): Booking {
  if (!record(row) || row.workspace_id !== workspace ||
      typeof row.id !== 'string' || !uuid.test(row.id) ||
      typeof row.code !== 'string' || !/^[A-F0-9]{10}$/.test(row.code) || !isDate(row.date) ||
      typeof row.start_time !== 'string' || !clock.test(row.start_time) ||
      typeof row.end_time !== 'string' || !clock.test(row.end_time) || row.start_time >= row.end_time ||
      typeof row.service_id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(row.service_id) ||
      typeof row.service_name !== 'string' || !row.service_name.trim() || Array.from(row.service_name).length > 120 ||
      typeof row.price !== 'number' || !Number.isInteger(row.price) || row.price < 0 || row.price > 2_147_483_647 ||
      (row.status !== 'booked' && row.status !== 'cancelled')) throw unavailable()
  return {
    id:row.id, code:row.code, date:row.date, time:row.start_time.slice(0,5), end:row.end_time.slice(0,5),
    serviceId:row.service_id, serviceName:row.service_name, price:row.price, status:row.status,
  }
}

// 接続先と台帳はWorkerが決定。ブラウザのAuthorizationや任意のフィルタは転送しない。
export function supabase(env: Keys, workspace: string, send: Send = fetch) {
  if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co\/?$/.test(env.SUPABASE_URL) ||
      !env.SUPABASE_SECRET_KEY?.startsWith('sb_secret_')) {
    throw new BookingError(503, '講座用Supabaseの接続設定が必要です。')
  }
  async function rpc<K extends keyof Params>(operation: K, params: Params[K]): Promise<Booking[]> {
    const url = new URL('/rest/v1/rpc/' + operation, env.SUPABASE_URL)
    const response = await send(url.toString(), {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(8000),
      headers: {
        apikey: env.SUPABASE_SECRET_KEY,
        'Content-Type':'application/json',
        ...(operation === 'clinic_list' ? {Prefer:'count=exact'} : {}),
      },
      body: JSON.stringify({...params, p_workspace:workspace}),
    }).catch(() => { throw unavailable() })
    const raw: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      if (raw && typeof raw === 'object' && 'code' in raw && raw.code === '23P01') {
        throw new BookingError(409, 'この枠は予約できません。別の時間を選んでください。')
      }
      throw unavailable()
    }
    // 想定外の行や部分的な台帳が返った場合は表示を中止。台帳IDはブラウザに渡さない。
    if (!Array.isArray(raw) || (operation !== 'clinic_list' && raw.length > 1)) throw unavailable()
    const total = response.headers.get('content-range')?.split('/')[1]
    if (operation === 'clinic_list' && total && Number(total) > raw.length) {
      throw new BookingError(503, '表示上限を超えました。講師にお知らせください。')
    }
    return raw.map((row: unknown) => toBooking(row, workspace))
  }

  return {
    async list(date: string, activeOnly = false) {
      const rows = await rpc('clinic_list', {p_date:date, p_active_only:activeOnly})
      if (rows.some(row => row.date !== date || (activeOnly && row.status !== 'booked'))) throw unavailable()
      return rows
    },
    async create(b: NewBooking) {
      const [row] = await rpc('clinic_book', {
        p_date:b.date, p_start_time:b.time, p_end_time:b.end,
        p_service_id:b.serviceId, p_service_name:b.serviceName, p_price:b.price,
      })
      if (!row || row.status !== 'booked' || row.date !== b.date || row.time !== b.time || row.end !== b.end ||
          row.serviceId !== b.serviceId || row.serviceName !== b.serviceName || row.price !== b.price) throw unavailable()
      return row
    },
    async cancel(id: string) {
      if (!uuid.test(id)) {
        throw new BookingError(400, '予約IDを確認してください。')
      }
      const [row] = await rpc('clinic_cancel', {p_id:id})
      if (!row) throw new BookingError(409, '対象の予約が見つからないか、キャンセル済みです。')
      if (row.id.toLowerCase() !== id.toLowerCase() || row.status !== 'cancelled') throw unavailable()
      return row
    },
  }
}
