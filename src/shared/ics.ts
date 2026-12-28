import { zonedToUtcMs } from './time.ts'
import type { CreatedBooking } from './types.ts'

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n')
}

function toUtcStamp(instant: Date): string {
  return instant
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z')
}

/** RFC 5545 folds lines at 75 octets, and a continuation line starts with a space. */
function foldLine(line: string): string {
  const encoder = new TextEncoder()
  let folded = ''
  let octets = 0
  for (const char of line) {
    const size = encoder.encode(char).length
    if (octets + size > 75) {
      folded += '\r\n '
      octets = 1
    }
    folded += char
    octets += size
  }
  return folded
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
 * Generates an RFC 5545 .ics calendar event (zero dependencies). Times are in UTC, which needs
 * no VTIMEZONE definition; calendar apps show them in the reader's own time zone.
 */
export function buildIcsEvent(input: ReceiptFormatInput): string {
  const { clinicName, timezone, booking, formattedPrice, cancelUrl } = input
  const stamp = toUtcStamp(input.now ?? new Date())
  const utc = (clock: string) => toUtcStamp(new Date(zonedToUtcMs(booking.date, clock, timezone)))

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
    `DTSTART:${utc(booking.time)}`,
    `DTEND:${utc(booking.end)}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(descLines.join('\n'))}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ]
    .map(foldLine)
    .join('\r\n')
}
