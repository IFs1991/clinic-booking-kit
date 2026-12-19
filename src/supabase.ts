import type { Env } from '../cloudflare.config.ts'
import { BookingError, type Booking, type scheduleFor } from './booking.ts'

type Row = {
  id: string; code: string; date: string; start_time: string; end_time: string
  service_id: string; service_name: string; status: Booking['status']; workspace_id: string
}
type NewBooking = ReturnType<ReturnType<typeof scheduleFor>['prepare']>
type Keys = Pick<Env, 'SUPABASE_URL' | 'SUPABASE_SECRET_KEY'>
type Operation = 'clinic_list' | 'clinic_book' | 'clinic_cancel'
const unavailable = () => new BookingError(502, '予約台帳と通信できません。台帳を確認してから再度お試しください。')

// 接続先と台帳はWorkerが決定。ブラウザのAuthorizationや任意のフィルタは転送しない。
export function supabase(env: Keys, workspace: string, send: typeof fetch = fetch) {
  if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co\/?$/.test(env.SUPABASE_URL) ||
      !env.SUPABASE_SECRET_KEY?.startsWith('sb_secret_')) {
    throw new BookingError(503, '講座用Supabaseの接続設定が必要です。')
  }
  async function rpc(operation: Operation, params: object): Promise<Booking[]> {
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
    // 想定外の行や部分的な台帳が返った場合は表示を中止。内部IDはブラウザに渡さない。
    if (!Array.isArray(raw) || raw.some(r => r?.workspace_id !== workspace)) throw unavailable()
    const total = response.headers.get('content-range')?.split('/')[1]
    if (operation === 'clinic_list' && total && Number(total) > raw.length) {
      throw new BookingError(503, '表示上限を超えました。講師にお知らせください。')
    }
    return raw.map((r: Row) => ({
      id:r.id, code:r.code, date:r.date, time:r.start_time.slice(0,5), end:r.end_time.slice(0,5),
      serviceId:r.service_id, serviceName:r.service_name, status:r.status,
    }))
  }

  return {
    list(date: string, activeOnly = false) {
      return rpc('clinic_list', {p_date:date, p_active_only:activeOnly})
    },
    async create(b: NewBooking) {
      const [row] = await rpc('clinic_book', {
        p_date:b.date, p_start_time:b.time, p_end_time:b.end,
        p_service_id:b.serviceId, p_service_name:b.serviceName, p_price:b.price,
      })
      if (!row) throw unavailable()
      return row
    },
    async cancel(id: string) {
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
        throw new BookingError(400, '予約IDを確認してください。')
      }
      const [row] = await rpc('clinic_cancel', {p_id:id})
      if (!row) throw new BookingError(409, '対象の予約が見つからないか、キャンセル済みです。')
      return row
    },
  }
}
