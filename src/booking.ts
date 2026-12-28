import { BookingError } from './errors.ts'
import type {
  Booking,
  BusySlot,
  Clinic,
  CustomerField,
  DayAvailability,
  DaySchedule,
  HoursBlock,
  PublishedService,
  Service,
  Slot,
  WeekdayHours,
  WeekdayKey,
} from './shared/types.ts'
import {
  isClock,
  isCustomerField,
  isDate,
  isNonEmptyText,
  isPrice,
  isRecord,
  isServiceId,
  missingCustomerMessage,
} from './shared/validation.ts'

export type {
  Booking,
  BusySlot,
  Clinic,
  DayAvailability,
  DaySchedule,
  PublishedService,
  Service,
  Slot,
}
export { BookingError, isDate }

const DEFAULT_TIMEZONE = 'Asia/Tokyo'
const DEFAULT_LOCALE = 'ja-JP'
const DEFAULT_CURRENCY = 'JPY'
const DEFAULT_WINDOW_DAYS = 14
const DEFAULT_LEAD_TIME_MINUTES = 0
const WEEKDAY_KEYS: WeekdayKey[] = ['0', '1', '2', '3', '4', '5', '6']

// Typed by `Clinic` so that adding a setting there without listing it here fails to compile.
const CLINIC_KEYS: Record<keyof Clinic, true> = {
  $schema: true,
  name: true,
  timezone: true,
  locale: true,
  currency: true,
  bookingWindowDays: true,
  leadTimeMinutes: true,
  requiredCustomerFields: true,
  hours: true,
  weekdayHours: true,
  closedWeekdays: true,
  closedDates: true,
  stepMinutes: true,
  services: true,
}

const SERVICE_KEYS: Record<keyof Service, true> = {
  id: true,
  name: true,
  minutes: true,
  bufferMinutes: true,
  price: true,
  memo: true,
}

/** A misspelled optional setting would otherwise be ignored, e.g. opening a closed day. */
function assertKnownKeys(value: object, known: Record<string, true>, where: string): void {
  const unknown = Object.keys(value).filter((key) => !Object.hasOwn(known, key))
  if (unknown.length > 0) {
    throw new Error(
      `${where} に使えない設定名があります: ${unknown.map((key) => `"${key}"`).join(', ')}。使える設定名: ${Object.keys(known).join(', ')}`,
    )
  }
}

const toMinutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3))
const toClock = (n: number) =>
  [Math.floor(n / 60), n % 60].map((x) => String(x).padStart(2, '0')).join(':')

const isIntInRange = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && min <= v && v <= max

function isValidTimeBlockList(blocks: unknown): blocks is HoursBlock[] {
  return (
    Array.isArray(blocks) &&
    blocks.length > 0 &&
    blocks.every(
      (pair, i) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        isClock(pair[0]) &&
        isClock(pair[1]) &&
        pair[0] < pair[1] &&
        (i === 0 || (blocks[i - 1] as HoursBlock)[1] <= pair[0]),
    )
  )
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

function isValidLocale(locale: string): boolean {
  try {
    Intl.getCanonicalLocales(locale)
    return true
  } catch {
    return false
  }
}

// Constructing Intl.DateTimeFormat dominates CPU time, so keep one per configured time zone.
const zonedFormatters = new Map<string, Intl.DateTimeFormat>()

function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = zonedFormatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    zonedFormatters.set(timeZone, formatter)
  }
  return formatter
}

function getZonedParts(instant: Date, timeZone: string) {
  const map: Record<string, string> = {}
  for (const part of zonedFormatter(timeZone).formatToParts(instant)) {
    if (part.type !== 'literal') map[part.type] = part.value
  }
  const hour = map.hour === '24' ? '00' : (map.hour ?? '00')
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    date: `${map.year}-${map.month}-${map.day}`,
    hour,
    minute: map.minute ?? '00',
    second: map.second ?? '00',
  }
}

function zonedToUtcMs(date: string, time: string, timeZone: string): number {
  const guess = Date.parse(`${date}T${time}:00Z`)
  const asUtc = (ms: number) => {
    const p = getZonedParts(new Date(ms), timeZone)
    return Date.parse(`${p.date}T${p.hour}:${p.minute}:${p.second}Z`)
  }
  const offset1 = asUtc(guess) - guess
  const candidate = guess - offset1
  const offset2 = asUtc(candidate) - candidate
  return guess - offset2
}

function addCalendarDays(date: string, offsetDays: number): string {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + offsetDays)).toISOString().slice(0, 10)
}

function weekdayOf(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay()
}

type NormalizedClinic = {
  name: string
  timezone: string
  locale: string
  currency: string
  bookingWindowDays: number
  leadTimeMinutes: number
  requiredCustomerFields: CustomerField[]
  hours: HoursBlock[]
  weekdayHours: WeekdayHours
  closedWeekdays: number[]
  closedDates: Set<string>
  stepMinutes: number
  services: PublishedService[]
}

function normalizeConfig(input: unknown): NormalizedClinic {
  if (!isRecord(input)) throw new Error('clinic.json の内容を確認してください。')
  assertKnownKeys(input, CLINIC_KEYS, 'clinic.json')
  if (!isNonEmptyText(input.name) || Array.from(input.name).length > 120) {
    throw new Error('clinic.json の name を確認してください。')
  }
  if (!isIntInRange(input.stepMinutes, 1, 1440)) {
    throw new Error('clinic.json の stepMinutes を確認してください。')
  }

  const timezone = input.timezone === undefined ? DEFAULT_TIMEZONE : input.timezone
  if (!isNonEmptyText(timezone) || !isValidTimeZone(timezone)) {
    throw new Error('clinic.json の timezone には有効な IANA タイムゾーンを指定してください。')
  }

  const locale = input.locale === undefined ? DEFAULT_LOCALE : input.locale
  if (!isNonEmptyText(locale) || !isValidLocale(locale)) {
    throw new Error('clinic.json の locale には有効な BCP 47 ロケールを指定してください。')
  }

  const currency = input.currency === undefined ? DEFAULT_CURRENCY : input.currency
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new Error(
      'clinic.json の currency には3文字の通貨コード（例: JPY, USD）を指定してください。',
    )
  }

  const bookingWindowDays =
    input.bookingWindowDays === undefined ? DEFAULT_WINDOW_DAYS : input.bookingWindowDays
  if (!isIntInRange(bookingWindowDays, 1, 90)) {
    throw new Error('clinic.json の bookingWindowDays は 1〜90 の整数で指定してください。')
  }

  const leadTimeMinutes =
    input.leadTimeMinutes === undefined ? DEFAULT_LEAD_TIME_MINUTES : input.leadTimeMinutes
  if (!isIntInRange(leadTimeMinutes, 0, 43_200)) {
    throw new Error('clinic.json の leadTimeMinutes は 0〜43200 の整数で指定してください。')
  }

  const requiredCustomerFields =
    input.requiredCustomerFields === undefined ? [] : input.requiredCustomerFields
  if (!Array.isArray(requiredCustomerFields) || !requiredCustomerFields.every(isCustomerField)) {
    throw new Error(
      'clinic.json の requiredCustomerFields は "customerName" と "customerContact" の配列で指定してください。',
    )
  }

  const { hours, closedWeekdays, services } = input
  if (!Array.isArray(closedWeekdays) || !closedWeekdays.every((d) => isIntInRange(d, 0, 6))) {
    throw new Error('closedWeekdays は日曜を0とする0〜6の配列で指定してください。')
  }

  const closedDatesRaw = input.closedDates === undefined ? [] : input.closedDates
  if (!Array.isArray(closedDatesRaw) || !closedDatesRaw.every((d) => isDate(d))) {
    throw new Error('closedDates には YYYY-MM-DD の日付配列を指定してください。')
  }
  const closedDates = new Set(closedDatesRaw)

  if (!isValidTimeBlockList(hours)) {
    throw new Error('hours には重複しない営業時間を早い順に HH:MM で指定してください。')
  }

  const weekdayHours: WeekdayHours = {}
  if (input.weekdayHours !== undefined) {
    if (!isRecord(input.weekdayHours)) {
      throw new Error(
        'weekdayHours は曜日番号 "0"〜"6" をキーとするオブジェクトで指定してください。',
      )
    }
    for (const [key, value] of Object.entries(input.weekdayHours)) {
      if (!WEEKDAY_KEYS.includes(key as WeekdayKey) || !isValidTimeBlockList(value)) {
        throw new Error(
          'weekdayHours には曜日番号 "0"〜"6" と重複しない営業時間配列を指定してください。',
        )
      }
      weekdayHours[key as WeekdayKey] = value.map(([a, b]) => [a, b])
    }
  }

  const allBlocks: HoursBlock[] = [...hours, ...Object.values(weekdayHours).flat()]
  const longest = Math.max(...allBlocks.map(([a, b]) => toMinutes(b) - toMinutes(a)))

  if (!Array.isArray(services) || services.length === 0) {
    throw new Error('services の ID・名称・施術時間・料金と、IDの重複を確認してください。')
  }

  const normalizedServices: PublishedService[] = []
  const seenIds = new Set<string>()
  for (const [index, raw] of services.entries()) {
    if (!isRecord(raw)) {
      throw new Error('services の ID・名称・施術時間・料金と、IDの重複を確認してください。')
    }
    assertKnownKeys(raw, SERVICE_KEYS, `clinic.json の services[${index}]`)
    const bufferMinutes = raw.bufferMinutes === undefined ? 0 : raw.bufferMinutes
    if (
      !isServiceId(raw.id) ||
      seenIds.has(raw.id) ||
      !isNonEmptyText(raw.name) ||
      Array.from(raw.name).length > 120 ||
      !isIntInRange(raw.minutes, 1, 1440) ||
      !isIntInRange(bufferMinutes, 0, 240) ||
      raw.minutes + bufferMinutes > longest ||
      !isPrice(raw.price)
    ) {
      throw new Error('services の ID・名称・施術時間・料金と、IDの重複を確認してください。')
    }
    seenIds.add(raw.id)
    const quotePayload =
      bufferMinutes > 0
        ? [raw.id, raw.name, raw.minutes, raw.price, bufferMinutes]
        : [raw.id, raw.name, raw.minutes, raw.price]
    normalizedServices.push({
      id: raw.id,
      name: raw.name,
      minutes: raw.minutes,
      bufferMinutes,
      price: raw.price,
      quote: JSON.stringify(quotePayload),
    })
  }

  return {
    name: input.name,
    timezone,
    locale,
    currency,
    bookingWindowDays,
    leadTimeMinutes,
    requiredCustomerFields: [...requiredCustomerFields],
    hours: hours.map(([a, b]) => [a, b]),
    weekdayHours,
    closedWeekdays: [...closedWeekdays],
    closedDates,
    stepMinutes: input.stepMinutes,
    services: normalizedServices,
  }
}

export function validateDate(date: string): void {
  if (!isDate(date)) {
    throw new BookingError(400, '日付を YYYY-MM-DD で指定してください。', 'INVALID_DATE')
  }
}

export type PreparedBooking = {
  date: string
  time: string
  /** When the treatment ends. This is what customers see. */
  end: string
  /** `end` plus the service's buffer. The slot stays reserved until then. */
  blockedUntil: string
  serviceId: string
  serviceName: string
  price: number
}

export type CompiledClinic = NormalizedClinic

export function compileClinic(config: unknown): CompiledClinic {
  return normalizeConfig(config)
}

export function scheduleFromCompiled(clinic: CompiledClinic, now: () => Date = () => new Date()) {
  function hoursFor(date: string): HoursBlock[] {
    if (clinic.closedDates.has(date)) return []
    const wd = weekdayOf(date)
    if (clinic.closedWeekdays.includes(wd)) return []
    const override = clinic.weekdayHours[String(wd) as WeekdayKey]
    return override ?? clinic.hours
  }

  function calendar(instant: Date): DaySchedule[] {
    const today = getZonedParts(instant, clinic.timezone).date
    return Array.from({ length: clinic.bookingWindowDays }, (_, i) => {
      const date = addCalendarDays(today, i)
      return { date, open: hoursFor(date).length > 0 }
    })
  }

  function currentZonedNow() {
    const p = getZonedParts(now(), clinic.timezone)
    return { date: p.date, time: `${p.hour}:${p.minute}` }
  }

  function info() {
    const days = calendar(now())
    const [today] = days
    if (!today) throw new Error('本日の日付を取得できませんでした。')
    return {
      name: clinic.name,
      timezone: clinic.timezone,
      locale: clinic.locale,
      currency: clinic.currency,
      bookingWindowDays: clinic.bookingWindowDays,
      leadTimeMinutes: clinic.leadTimeMinutes,
      requiredCustomerFields: [...clinic.requiredCustomerFields],
      services: structuredClone(clinic.services),
      today: today.date,
      days,
    }
  }

  // Only slots on the cutoff's own local date need an exact time zone conversion;
  // any other date is entirely before or after it.
  function acceptsFrom(instant: Date): (date: string, time: string) => boolean {
    const cutoffMs = instant.getTime() + clinic.leadTimeMinutes * 60_000
    const cutoffDate = getZonedParts(new Date(cutoffMs), clinic.timezone).date
    return (date, time) =>
      date === cutoffDate
        ? zonedToUtcMs(date, time, clinic.timezone) >= cutoffMs
        : date > cutoffDate
  }

  function computeSlotsForDay(
    date: string,
    service: PublishedService,
    busy: readonly BusySlot[],
    accepts: (date: string, time: string) => boolean,
  ): Slot[] {
    const blocks = hoursFor(date)
    if (blocks.length === 0) return []
    const active = busy.filter((b) => b.date === date)
    const span = service.minutes + service.bufferMinutes
    const result: Slot[] = []
    for (const [from, to] of blocks) {
      for (let m = toMinutes(from); m + span <= toMinutes(to); m += clinic.stepMinutes) {
        const time = toClock(m)
        const blockedUntil = toClock(m + span)
        const available =
          accepts(date, time) && !active.some((b) => b.time < blockedUntil && time < b.end)
        result.push({ time, end: toClock(m + service.minutes), available })
      }
    }
    return result
  }

  function schedule(date: string, service: PublishedService, busy: readonly BusySlot[]): Slot[] {
    const instant = now()
    const day = calendar(instant).find((d) => d.date === date)
    if (!day) {
      throw new BookingError(
        400,
        `本日から${clinic.bookingWindowDays}日間の日付を選んでください。`,
        'OUT_OF_BOOKING_WINDOW',
      )
    }
    if (!day.open) return []
    return computeSlotsForDay(date, service, busy, acceptsFrom(instant))
  }

  function requireService(serviceId: string): PublishedService {
    const service = clinic.services.find((s) => s.id === serviceId)
    if (!service) {
      throw new BookingError(400, 'メニューを選んでください。', 'VALIDATION_ERROR')
    }
    return service
  }

  function requireCustomer(customer: Partial<Record<CustomerField, string>>): void {
    const missing = clinic.requiredCustomerFields.filter((field) => !customer[field])
    if (missing.length > 0) {
      throw new BookingError(400, missingCustomerMessage(missing), 'VALIDATION_ERROR')
    }
  }

  function slots(date: string, serviceId: string, busy: readonly BusySlot[]): Slot[] {
    const service = requireService(serviceId)
    return schedule(date, service, busy)
  }

  function availability(serviceId: string, busy: readonly BusySlot[]): DayAvailability[] {
    const service = requireService(serviceId)
    const instant = now()
    const days = calendar(instant)
    const accepts = acceptsFrom(instant)
    return days.map((day) => {
      if (!day.open) {
        return { date: day.date, open: false, availableCount: 0, firstAvailableTime: null }
      }
      const daySlots = computeSlotsForDay(day.date, service, busy, accepts)
      const openSlots = daySlots.filter((s) => s.available)
      return {
        date: day.date,
        open: true,
        availableCount: openSlots.length,
        firstAvailableTime: openSlots[0]?.time ?? null,
      }
    })
  }

  function prepare(date: string, time: string, serviceId: string, quote: string): PreparedBooking {
    const service = clinic.services.find((s) => s.id === serviceId)
    if (!service || service.quote !== quote) {
      throw new BookingError(
        409,
        'メニューが変更されました。最新の内容を確認して選び直してください。',
        'QUOTE_STALE',
      )
    }
    const slot = schedule(date, service, []).find((s) => s.time === time)
    if (!slot) {
      throw new BookingError(400, '営業時間内の予約枠を選んでください。', 'INVALID_SLOT')
    }
    if (!slot.available) {
      throw new BookingError(
        409,
        'この枠は受付締切を過ぎているため予約できません。別の時間を選んでください。',
        'BOOKING_CUTOFF',
      )
    }
    return {
      date,
      time,
      end: slot.end,
      blockedUntil: toClock(toMinutes(time) + service.minutes + service.bufferMinutes),
      serviceId,
      serviceName: service.name,
      price: service.price,
    }
  }

  return {
    timezone: clinic.timezone,
    locale: clinic.locale,
    currency: clinic.currency,
    bookingWindowDays: clinic.bookingWindowDays,
    leadTimeMinutes: clinic.leadTimeMinutes,
    currentZonedNow,
    hoursFor,
    info,
    requireService,
    requireCustomer,
    slots,
    availability,
    prepare,
  }
}

export function scheduleFor(config: unknown, now: () => Date = () => new Date()) {
  return scheduleFromCompiled(compileClinic(config), now)
}
