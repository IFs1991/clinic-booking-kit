import type { PreparedBooking } from './booking.ts'
import { BookingError } from './errors.ts'
import { logError } from './logger.ts'
import type { AdminBooking, Booking, BusySlot, LedgerPage } from './shared/types.ts'
import {
  BOOKING_CODE_PATTERN,
  CLOCK_SECONDS_PATTERN,
  isDate,
  isPrice,
  isRecord,
  isServiceId,
  isUuid,
} from './shared/validation.ts'

export type Send = (url: string, init: RequestInit) => Promise<Response>
export type SupabaseKeys = {
  SUPABASE_URL?: string
  SUPABASE_SECRET_KEY?: string
}

type RpcParams = {
  clinic_busy_slots: { p_from: string; p_to: string }
  clinic_bookings_page: {
    p_date: string
    p_active_only: boolean
    p_limit: number
    p_offset: number
  }
  clinic_create_booking: {
    p_date: string
    p_start_time: string
    p_end_time: string
    p_service_id: string
    p_service_name: string
    p_price: number
    p_customer_name: string | null
    p_customer_contact: string | null
    p_notes: string | null
    p_cancel_token_hash: string | null
    p_idempotency_key: string | null
    p_service_end_time: string
  }
  clinic_cancel_booking: {
    p_id: string
    p_min_date: string | null
    p_min_time: string | null
  }
  clinic_erase_customer: {
    p_id: string
    p_min_date: string | null
    p_min_time: string | null
  }
  clinic_cancel_by_token: {
    p_cancel_token_hash: string
    p_min_date: string | null
    p_min_time: string | null
  }
}

const JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

const unavailable = () =>
  new BookingError(
    502,
    '予約台帳と通信できません。しばらく待ってから台帳を確認してください。',
    'UPSTREAM_ERROR',
  )

export function isValidSupabaseUrl(raw: string | undefined): raw is string {
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    if (parsed.username || parsed.password) return false
    if (parsed.protocol === 'https:') return Boolean(parsed.hostname)
    if (parsed.protocol === 'http:') return LOOPBACK_HOSTS.has(parsed.hostname)
    return false
  } catch {
    return false
  }
}

export function isValidSupabaseKey(raw: string | undefined): raw is string {
  return typeof raw === 'string' && raw.length >= 20 && !/\s/.test(raw)
}

function toBaseBooking(row: unknown, workspace: string): Booking {
  // `end_time` includes the buffer; older bookings have no separate treatment end.
  const serviceEnd = isRecord(row) ? (row.service_end_time ?? row.end_time) : undefined
  if (
    !isRecord(row) ||
    typeof serviceEnd !== 'string' ||
    !CLOCK_SECONDS_PATTERN.test(serviceEnd) ||
    row.workspace_id !== workspace ||
    !isUuid(row.id) ||
    typeof row.code !== 'string' ||
    !BOOKING_CODE_PATTERN.test(row.code) ||
    !isDate(row.date) ||
    typeof row.start_time !== 'string' ||
    !CLOCK_SECONDS_PATTERN.test(row.start_time) ||
    typeof row.end_time !== 'string' ||
    !CLOCK_SECONDS_PATTERN.test(row.end_time) ||
    row.start_time >= serviceEnd ||
    serviceEnd > row.end_time ||
    !isServiceId(row.service_id) ||
    typeof row.service_name !== 'string' ||
    !row.service_name.trim() ||
    Array.from(row.service_name).length > 120 ||
    !isPrice(row.price) ||
    (row.status !== 'booked' && row.status !== 'cancelled')
  ) {
    throw unavailable()
  }
  return {
    id: row.id,
    code: row.code,
    date: row.date,
    time: row.start_time.slice(0, 5),
    end: serviceEnd.slice(0, 5),
    serviceId: row.service_id,
    serviceName: row.service_name,
    price: row.price,
    status: row.status,
  }
}

function toAdminBooking(row: unknown, workspace: string): AdminBooking {
  const base = toBaseBooking(row, workspace)
  const r = row as Record<string, unknown>
  const out: AdminBooking = { ...base }
  if (typeof r.customer_name === 'string' && r.customer_name.trim()) {
    out.customerName = r.customer_name
  }
  if (typeof r.customer_contact === 'string' && r.customer_contact.trim()) {
    out.customerContact = r.customer_contact
  }
  if (typeof r.notes === 'string' && r.notes.length > 0) {
    out.notes = r.notes
  }
  if (typeof r.cancelled_at === 'string' && r.cancelled_at.trim()) {
    out.cancelledAt = r.cancelled_at
  }
  const blockedUntil = String(r.end_time).slice(0, 5)
  if (blockedUntil !== base.end) out.blockedUntil = blockedUntil
  return out
}

function toBusySlot(row: unknown): BusySlot {
  if (
    !isRecord(row) ||
    !isDate(row.date) ||
    typeof row.start_time !== 'string' ||
    !CLOCK_SECONDS_PATTERN.test(row.start_time) ||
    typeof row.end_time !== 'string' ||
    !CLOCK_SECONDS_PATTERN.test(row.end_time) ||
    row.start_time >= row.end_time
  ) {
    throw unavailable()
  }
  return {
    date: row.date,
    time: row.start_time.slice(0, 5),
    end: row.end_time.slice(0, 5),
  }
}

/** Current date and time in the clinic's time zone. */
type ZonedNow = { date: string; time: string }

export type CreateBookingOptions = {
  customerName?: string
  customerContact?: string
  notes?: string
  cancelTokenHash?: string
  idempotencyKey?: string
}

// Worker determines the database endpoint and tenant workspace.
// Browser Authorization headers and arbitrary query filters are never forwarded.
export function supabase(env: SupabaseKeys, workspace: string, send: Send = fetch) {
  if (!isValidSupabaseUrl(env.SUPABASE_URL) || !isValidSupabaseKey(env.SUPABASE_SECRET_KEY)) {
    throw new BookingError(
      503,
      'Supabase の接続設定（SUPABASE_URL / SUPABASE_SECRET_KEY）が必要です。',
      'NOT_CONFIGURED',
    )
  }

  const baseUrl = env.SUPABASE_URL
  const apiKey = env.SUPABASE_SECRET_KEY
  const isJwt = JWT_PATTERN.test(apiKey)

  async function rpc<K extends keyof RpcParams>(
    operation: K,
    params: RpcParams[K],
  ): Promise<unknown[]> {
    const url = new URL(`/rest/v1/rpc/${operation}`, baseUrl)
    const headers: Record<string, string> = {
      apikey: apiKey,
      'Content-Type': 'application/json',
      ...(isJwt ? { Authorization: `Bearer ${apiKey}` } : {}),
    }

    let response: Response
    try {
      response = await send(url.toString(), {
        method: 'POST',
        // workerd rejects 'error'. 'manual' never forwards the key; a 3xx falls through to !response.ok.
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
        headers,
        body: JSON.stringify({ ...params, p_workspace: workspace }),
      })
    } catch (error) {
      logError('supabase.network_error', {
        operation,
        errorName: error instanceof Error ? error.name : 'unknown',
      })
      throw unavailable()
    }

    const raw: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      const pgCode = isRecord(raw) && typeof raw.code === 'string' ? raw.code : undefined
      if (pgCode === '23P01') {
        throw new BookingError(
          409,
          'この枠は予約できません。別の時間を選んでください。',
          'SLOT_CONFLICT',
        )
      }
      if (pgCode === 'P0003') {
        throw new BookingError(
          409,
          '同じ Idempotency-Key で異なる予約内容が送信されました。',
          'IDEMPOTENCY_CONFLICT',
        )
      }
      if (pgCode === 'P0004') {
        throw new BookingError(409, 'この予約はすでにキャンセルされています。', 'ALREADY_CANCELLED')
      }
      if (pgCode === 'P0005') {
        throw new BookingError(
          409,
          '開始時刻を過ぎた予約はキャンセルできません。',
          'PAST_BOOKING_CANCEL_FORBIDDEN',
        )
      }
      if (pgCode === 'P0006') {
        throw new BookingError(
          409,
          'これからの予約の個人情報は削除できません。先に予約をキャンセルしてください。',
          'ACTIVE_BOOKING_ERASE_FORBIDDEN',
        )
      }
      logError('supabase.rpc_error', {
        operation,
        httpStatus: response.status,
        pgCode: pgCode ?? null,
      })
      throw unavailable()
    }

    if (!Array.isArray(raw)) {
      logError('supabase.invalid_response', { operation, reason: 'non_array_body' })
      throw unavailable()
    }
    return raw
  }

  /** Changes one booking and confirms that the returned row really shows the change. */
  async function changeById(
    operation: 'clinic_cancel_booking' | 'clinic_erase_customer',
    id: string,
    minNow: ZonedNow | undefined,
    isChanged: (booking: AdminBooking) => boolean,
  ): Promise<AdminBooking> {
    if (!isUuid(id)) {
      throw new BookingError(400, '予約IDを確認してください。', 'VALIDATION_ERROR')
    }
    const raw = await rpc(operation, {
      p_id: id,
      p_min_date: minNow?.date ?? null,
      p_min_time: minNow?.time ?? null,
    })
    if (raw.length > 1) {
      logError('supabase.invalid_response', { operation, reason: 'multiple_rows' })
      throw unavailable()
    }
    const [first] = raw
    if (!first) {
      throw new BookingError(404, '対象の予約が見つかりません。', 'NOT_FOUND')
    }
    const booking = toAdminBooking(first, workspace)
    if (booking.id.toLowerCase() !== id.toLowerCase() || !isChanged(booking)) {
      logError('supabase.invalid_response', { operation, reason: 'change_mismatch' })
      throw unavailable()
    }
    return booking
  }

  return {
    async busyRange(from: string, to: string): Promise<BusySlot[]> {
      const raw = await rpc('clinic_busy_slots', { p_from: from, p_to: to })
      const [envelope] = raw
      if (
        raw.length !== 1 ||
        !isRecord(envelope) ||
        !Array.isArray(envelope.slots) ||
        envelope.total_count !== envelope.slots.length
      ) {
        logError('supabase.invalid_response', {
          operation: 'clinic_busy_slots',
          reason: 'envelope_validation',
        })
        throw unavailable()
      }
      try {
        const slots = envelope.slots.map(toBusySlot)
        if (slots.some((s) => s.date < from || s.date > to)) throw unavailable()
        return slots
      } catch (error) {
        logError('supabase.invalid_response', {
          operation: 'clinic_busy_slots',
          reason: 'row_validation',
        })
        throw error
      }
    },

    async listPage(
      date: string,
      opts: { activeOnly?: boolean; limit?: number; offset?: number } = {},
    ): Promise<LedgerPage> {
      const limit = opts.limit ?? 50
      const offset = opts.offset ?? 0
      const activeOnly = opts.activeOnly ?? false
      const raw = await rpc('clinic_bookings_page', {
        p_date: date,
        p_active_only: activeOnly,
        p_limit: limit,
        p_offset: offset,
      })
      const [envelope] = raw
      if (
        raw.length !== 1 ||
        !isRecord(envelope) ||
        typeof envelope.total_count !== 'number' ||
        !Number.isInteger(envelope.total_count) ||
        envelope.total_count < 0 ||
        !Array.isArray(envelope.bookings)
      ) {
        logError('supabase.invalid_response', {
          operation: 'clinic_bookings_page',
          reason: 'envelope_validation',
        })
        throw unavailable()
      }
      try {
        const bookings = envelope.bookings.map((row) => toAdminBooking(row, workspace))
        if (bookings.some((b) => b.date !== date || (activeOnly && b.status !== 'booked'))) {
          throw unavailable()
        }
        return {
          bookings,
          total: envelope.total_count,
          limit,
          offset,
          hasMore: offset + bookings.length < envelope.total_count,
        }
      } catch (error) {
        logError('supabase.invalid_response', {
          operation: 'clinic_bookings_page',
          reason: 'row_validation',
        })
        throw error
      }
    },

    async create(
      b: PreparedBooking,
      opts: CreateBookingOptions = {},
    ): Promise<{ booking: AdminBooking; replayed: boolean }> {
      const raw = await rpc('clinic_create_booking', {
        p_date: b.date,
        p_start_time: b.time,
        p_end_time: b.blockedUntil,
        p_service_id: b.serviceId,
        p_service_name: b.serviceName,
        p_price: b.price,
        p_customer_name: opts.customerName ?? null,
        p_customer_contact: opts.customerContact ?? null,
        p_notes: opts.notes ?? null,
        p_cancel_token_hash: opts.cancelTokenHash ?? null,
        p_idempotency_key: opts.idempotencyKey ?? null,
        p_service_end_time: b.end,
      })
      const [first] = raw
      if (raw.length !== 1 || !isRecord(first) || typeof first.replayed !== 'boolean') {
        logError('supabase.invalid_response', {
          operation: 'clinic_create_booking',
          reason: 'row_count_or_replay_flag',
        })
        throw unavailable()
      }
      let booking: AdminBooking
      try {
        booking = toAdminBooking(first, workspace)
      } catch (error) {
        logError('supabase.invalid_response', {
          operation: 'clinic_create_booking',
          reason: 'row_validation',
        })
        throw error
      }
      if (
        booking.date !== b.date ||
        booking.time !== b.time ||
        booking.end !== b.end ||
        (booking.blockedUntil ?? booking.end) !== b.blockedUntil ||
        booking.serviceId !== b.serviceId ||
        booking.serviceName !== b.serviceName ||
        booking.price !== b.price ||
        (!first.replayed && booking.status !== 'booked')
      ) {
        logError('supabase.invalid_response', {
          operation: 'clinic_create_booking',
          reason: 'booking_mismatch',
        })
        throw unavailable()
      }
      return { booking, replayed: first.replayed }
    },

    cancelById(id: string, minNow?: ZonedNow): Promise<AdminBooking> {
      return changeById('clinic_cancel_booking', id, minNow, (b) => b.status === 'cancelled')
    },

    eraseCustomer(id: string, minNow?: ZonedNow): Promise<AdminBooking> {
      return changeById(
        'clinic_erase_customer',
        id,
        minNow,
        (b) => !b.customerName && !b.customerContact && !b.notes,
      )
    },

    async cancelByToken(cancelTokenHash: string, minNow?: ZonedNow): Promise<Booking> {
      const raw = await rpc('clinic_cancel_by_token', {
        p_cancel_token_hash: cancelTokenHash,
        p_min_date: minNow?.date ?? null,
        p_min_time: minNow?.time ?? null,
      })
      if (raw.length > 1) {
        logError('supabase.invalid_response', {
          operation: 'clinic_cancel_by_token',
          reason: 'multiple_rows',
        })
        throw unavailable()
      }
      const [first] = raw
      if (!first) {
        throw new BookingError(404, '対象の予約が見つかりません。', 'NOT_FOUND')
      }
      const booking = toBaseBooking(first, workspace)
      if (booking.status !== 'cancelled') {
        logError('supabase.invalid_response', {
          operation: 'clinic_cancel_by_token',
          reason: 'cancel_mismatch',
        })
        throw unavailable()
      }
      return booking
    },
  }
}
