import type {
  AdminBooking,
  Booking,
  ClinicInfo,
  CreatedBooking,
  CustomerField,
  DayAvailability,
  LedgerPage,
  PublishedService,
  Slot,
} from './types.ts'

export const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export const CLOCK_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/
export const CLOCK_SECONDS_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d:00$/
export const SERVICE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
export const BOOKING_CODE_PATTERN = /^[A-F0-9]{10}$/
export const CANCEL_TOKEN_PATTERN = /^[a-zA-Z0-9_-]{32,128}$/
export const IDEMPOTENCY_KEY_PATTERN = /^[a-zA-Z0-9_.:-]{1,128}$/

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export const isNonEmptyText = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0

export const isPrice = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 2_147_483_647

export const isClock = (v: unknown): v is string => typeof v === 'string' && CLOCK_PATTERN.test(v)

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_PATTERN.test(v)

export const isServiceId = (v: unknown): v is string =>
  typeof v === 'string' && SERVICE_ID_PATTERN.test(v)

export const isCancelToken = (v: unknown): v is string =>
  typeof v === 'string' && CANCEL_TOKEN_PATTERN.test(v)

export const isIdempotencyKey = (v: unknown): v is string =>
  typeof v === 'string' && IDEMPOTENCY_KEY_PATTERN.test(v)

export const isCustomerField = (v: unknown): v is CustomerField =>
  v === 'customerName' || v === 'customerContact'

const CUSTOMER_FIELD_LABELS: Record<CustomerField, string> = {
  customerName: 'お名前',
  customerContact: 'ご連絡先（メールまたは電話番号）',
}

export const missingCustomerMessage = (missing: readonly CustomerField[]): string =>
  `${missing.map((field) => CUSTOMER_FIELD_LABELS[field]).join('と')}を入力してください。`

export function isDate(date: unknown): date is string {
  const instant =
    typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && !date.startsWith('0000')
      ? Date.parse(`${date}T00:00:00Z`)
      : Number.NaN
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === date
}

export function isPublishedService(v: unknown): v is PublishedService {
  return (
    isRecord(v) &&
    isServiceId(v.id) &&
    isNonEmptyText(v.name) &&
    isNonEmptyText(v.quote) &&
    isPrice(v.price) &&
    typeof v.minutes === 'number' &&
    Number.isInteger(v.minutes) &&
    v.minutes > 0 &&
    typeof v.bufferMinutes === 'number' &&
    Number.isInteger(v.bufferMinutes) &&
    v.bufferMinutes >= 0
  )
}

export function isClinicInfo(v: unknown): v is ClinicInfo {
  return (
    isRecord(v) &&
    isNonEmptyText(v.name) &&
    isNonEmptyText(v.timezone) &&
    isNonEmptyText(v.locale) &&
    isNonEmptyText(v.currency) &&
    typeof v.bookingWindowDays === 'number' &&
    Number.isInteger(v.bookingWindowDays) &&
    v.bookingWindowDays >= 1 &&
    typeof v.leadTimeMinutes === 'number' &&
    Number.isInteger(v.leadTimeMinutes) &&
    v.leadTimeMinutes >= 0 &&
    Array.isArray(v.requiredCustomerFields) &&
    v.requiredCustomerFields.every(isCustomerField) &&
    isDate(v.today) &&
    (v.authMode === 'public' || v.authMode === 'workshop') &&
    typeof v.adminAuthRequired === 'boolean' &&
    (v.seat === undefined || isNonEmptyText(v.seat)) &&
    (v.expiresAt === undefined ||
      (isNonEmptyText(v.expiresAt) && Number.isFinite(Date.parse(v.expiresAt)))) &&
    Array.isArray(v.days) &&
    v.days.length > 0 &&
    v.days.every((d: unknown) => isRecord(d) && isDate(d.date) && typeof d.open === 'boolean') &&
    Array.isArray(v.services) &&
    v.services.length > 0 &&
    v.services.every(isPublishedService)
  )
}

export function isSlots(v: unknown): v is Slot[] {
  return (
    Array.isArray(v) &&
    v.every(
      (s: unknown) =>
        isRecord(s) &&
        isClock(s.time) &&
        isClock(s.end) &&
        s.time < s.end &&
        typeof s.available === 'boolean',
    )
  )
}

export function isAvailability(v: unknown): v is DayAvailability[] {
  return (
    Array.isArray(v) &&
    v.every(
      (d: unknown) =>
        isRecord(d) &&
        isDate(d.date) &&
        typeof d.open === 'boolean' &&
        typeof d.availableCount === 'number' &&
        Number.isInteger(d.availableCount) &&
        d.availableCount >= 0 &&
        (d.firstAvailableTime === null || isClock(d.firstAvailableTime)),
    )
  )
}

export function isBooking(v: unknown): v is Booking {
  return (
    isRecord(v) &&
    isNonEmptyText(v.id) &&
    isNonEmptyText(v.code) &&
    isDate(v.date) &&
    isClock(v.time) &&
    isClock(v.end) &&
    v.time < v.end &&
    isServiceId(v.serviceId) &&
    isNonEmptyText(v.serviceName) &&
    isPrice(v.price) &&
    (v.status === 'booked' || v.status === 'cancelled')
  )
}

export function isCreatedBooking(v: unknown): v is CreatedBooking {
  if (!isRecord(v) || !isBooking(v)) return false
  const rec: Record<string, unknown> = v
  return rec.cancelToken === undefined || isCancelToken(rec.cancelToken)
}

export function isAdminBooking(v: unknown): v is AdminBooking {
  if (!isRecord(v) || !isBooking(v)) return false
  const rec: Record<string, unknown> = v
  return (
    (rec.customerName === undefined || typeof rec.customerName === 'string') &&
    (rec.customerContact === undefined || typeof rec.customerContact === 'string') &&
    (rec.notes === undefined || typeof rec.notes === 'string') &&
    (rec.cancelledAt === undefined || typeof rec.cancelledAt === 'string') &&
    (rec.blockedUntil === undefined || isClock(rec.blockedUntil))
  )
}

export function isLedgerPage(v: unknown): v is LedgerPage {
  return (
    isRecord(v) &&
    Array.isArray(v.bookings) &&
    v.bookings.every(isAdminBooking) &&
    typeof v.total === 'number' &&
    Number.isInteger(v.total) &&
    v.total >= 0 &&
    typeof v.limit === 'number' &&
    Number.isInteger(v.limit) &&
    v.limit >= 1 &&
    typeof v.offset === 'number' &&
    Number.isInteger(v.offset) &&
    v.offset >= 0 &&
    typeof v.hasMore === 'boolean'
  )
}
