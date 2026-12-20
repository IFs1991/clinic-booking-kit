import type { CreatedBooking } from './types.ts'

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n')
}

function toCompactDate(isoDate: string): string {
  return isoDate.replace(/-/g, '')
}

function toCompactTime(clock: string): string {
  return `${clock.replace(':', '')}00`
}

function toUtcStamp(instant: Date): string {
  return instant
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')
}

export type ReceiptFormatInput = {
  clinicName: string
  timezone: string
  booking: CreatedBooking
  formattedPrice: string
  formattedDate: string
  cancelUrl?: string
  now?: Date
}

export function buildCancelUrl(origin: string, cancelToken: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '')
  return `${cleanOrigin}/#cancel?token=${encodeURIComponent(cancelToken)}`
}

export function buildReceiptText(input: ReceiptFormatInput): string {
  const { clinicName, booking, formattedPrice, formattedDate, cancelUrl } = input
  const lines = [
    `${clinicName} ご予約控え`,
    `予約番号: #${booking.code}`,
    `メニュー: ${booking.serviceName}（${formattedPrice}）`,
    `日時: ${formattedDate} ${booking.time} 〜 ${booking.end}（${input.timezone}）`,
  ]
  if (cancelUrl) {
    lines.push(`キャンセル用URL: ${cancelUrl}`)
  }
  if (booking.cancelToken) {
    lines.push(`キャンセル用トークン: ${booking.cancelToken}`)
  }
  return lines.join('\n')
}

/**
 * Generates an RFC 5545 compliant .ics calendar event string (zero dependencies).
 */
export function buildIcsEvent(input: ReceiptFormatInput): string {
  const { clinicName, timezone, booking, formattedPrice, cancelUrl } = input
  const stamp = toUtcStamp(input.now ?? new Date())
  const datePart = toCompactDate(booking.date)
  const startPart = toCompactTime(booking.time)
  const endPart = toCompactTime(booking.end)

  const descLines = [
    `予約番号: #${booking.code}`,
    `メニュー: ${booking.serviceName} (${formattedPrice})`,
  ]
  if (cancelUrl) descLines.push(`キャンセルURL: ${cancelUrl}`)

  const summary = `${clinicName} - ${booking.serviceName}`

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Clinic Booking Kit//Booking//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${booking.id}@clinic-booking-kit`,
    `DTSTAMP:${stamp}`,
    `DTSTART;TZID=${timezone}:${datePart}T${startPart}`,
    `DTEND;TZID=${timezone}:${datePart}T${endPart}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(descLines.join('\n'))}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')
}
