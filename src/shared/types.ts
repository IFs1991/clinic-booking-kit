import type { ErrorCode } from '../errors.ts'

export type { ErrorCode }

export type ApiErrorBody = {
  error: string
  code: ErrorCode
}

export type HoursBlock = [string, string]
export type WeekdayKey = '0' | '1' | '2' | '3' | '4' | '5' | '6'
export type WeekdayHours = Partial<Record<WeekdayKey, HoursBlock[]>>

export type Service = {
  id: string
  name: string
  minutes: number
  price: number
  bufferMinutes?: number
  /** Internal note: accepted in clinic.json but never published. */
  memo?: string
}

export type PublishedService = {
  id: string
  name: string
  minutes: number
  price: number
  bufferMinutes: number
  quote: string
}

export type CustomerField = 'customerName' | 'customerContact'

export type Clinic = {
  $schema?: string
  name: string
  timezone?: string
  locale?: string
  currency?: string
  bookingWindowDays?: number
  leadTimeMinutes?: number
  requiredCustomerFields?: CustomerField[]
  hours: HoursBlock[]
  weekdayHours?: WeekdayHours
  closedWeekdays: number[]
  closedDates?: string[]
  stepMinutes: number
  services: Service[]
}

export type BookingStatus = 'booked' | 'cancelled'

export type Booking = {
  id: string
  code: string
  date: string
  time: string
  end: string
  serviceId: string
  serviceName: string
  price: number
  status: BookingStatus
}

export type CreatedBooking = Booking & {
  cancelToken?: string
}

export type AdminBooking = Booking & {
  customerName?: string
  customerContact?: string
  notes?: string
  cancelledAt?: string
  /** Set when a buffer keeps the slot reserved after `end`. */
  blockedUntil?: string
}

/** Reserved time including buffers, so `end` can be later than the `end` customers see. */
export type BusySlot = {
  date: string
  time: string
  end: string
}

export type Slot = {
  time: string
  end: string
  available: boolean
}

export type DaySchedule = {
  date: string
  open: boolean
}

export type DayAvailability = {
  date: string
  open: boolean
  availableCount: number
  firstAvailableTime: string | null
}

export type AuthMode = 'public' | 'workshop'

export type ClinicInfo = {
  name: string
  timezone: string
  locale: string
  currency: string
  bookingWindowDays: number
  leadTimeMinutes: number
  requiredCustomerFields: CustomerField[]
  today: string
  days: DaySchedule[]
  services: PublishedService[]
  authMode: AuthMode
  adminAuthRequired: boolean
  seat?: string
  expiresAt?: string
}

export type LedgerPage = {
  bookings: AdminBooking[]
  total: number
  limit: number
  offset: number
  hasMore: boolean
}

export type CreateBookingInput = {
  date: string
  time: string
  serviceId: string
  quote: string
  customerName?: string
  customerContact?: string
  notes?: string
}

export type HealthInfo = {
  ok: true
  service: string
  version: string
  authMode: AuthMode
  timezone: string
}
