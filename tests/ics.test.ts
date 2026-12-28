import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCancelUrl, buildIcsEvent, buildReceiptText } from '../src/shared/ics.ts'

const booking = {
  id: '00000000-0000-4000-8000-000000000099',
  code: 'AB12CD34EF',
  date: '2027-02-01',
  time: '10:00',
  end: '10:45',
  serviceId: 'regular',
  serviceName: '鍼灸施術; 特別,コース',
  price: 5500,
  status: 'booked' as const,
  cancelToken: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
}

test('キャンセル URL・控えテキスト・.ics を生成する', () => {
  const cancelUrl = buildCancelUrl('https://clinic.example/', booking.cancelToken)
  assert.equal(cancelUrl, `https://clinic.example/#cancel?token=${booking.cancelToken}`)

  const receipt = buildReceiptText({
    clinicName: 'こもれび鍼灸院',
    timezone: 'Asia/Tokyo',
    booking,
    formattedPrice: '¥5,500',
    formattedDate: '2027年2月1日（月）',
    cancelUrl,
  })
  assert.match(receipt, /#AB12CD34EF/)
  assert.match(receipt, /https:\/\/clinic\.example\/#cancel\?token=/)
  assert.match(receipt, /Asia\/Tokyo/)

  const ics = buildIcsEvent({
    clinicName: 'こもれび鍼灸院',
    timezone: 'Asia/Tokyo',
    booking,
    formattedPrice: '¥5,500',
    formattedDate: '2027年2月1日（月）',
    cancelUrl,
    now: new Date('2027-01-31T15:00:00.000Z'),
  })
  assert.ok(ics.includes('\r\n'))
  assert.match(ics, /BEGIN:VCALENDAR\r\n/)
  assert.match(ics, /UID:00000000-0000-4000-8000-000000000099@clinic-booking-kit\r\n/)
  assert.match(ics, /DTSTAMP:20270131T150000Z\r\n/)
  assert.match(ics, /DTSTART:20270201T010000Z\r\n/)
  assert.match(ics, /DTEND:20270201T014500Z\r\n/)
  assert.match(ics, /SUMMARY:こもれび鍼灸院 - 鍼灸施術\\; 特別\\,コース\r\n/)
  assert.match(ics, /DESCRIPTION:予約番号: #AB12CD34EF\\n/)
  assert.match(ics, /END:VCALENDAR\r\n$/)
})

const icsFor = (timezone: string, change: Partial<typeof booking> = {}) =>
  buildIcsEvent({
    clinicName: 'こもれび鍼灸院',
    timezone,
    booking: { ...booking, ...change },
    formattedPrice: '¥5,500',
    formattedDate: '',
    cancelUrl: buildCancelUrl('https://clinic.example', booking.cancelToken),
  })

test('.ics の時刻は、日付の繰り下がりや夏時間も含めて UTC で書く', () => {
  // TZID を使うなら VTIMEZONE の定義が必須になる。UTC なら定義なしで RFC 5545 に沿う。
  for (const [timezone, date, start] of [
    ['Asia/Tokyo', '2027-02-01', '20270131T230000Z'],
    ['America/New_York', '2027-01-15', '20270115T130000Z'],
    ['America/New_York', '2027-07-01', '20270701T120000Z'],
  ] as const) {
    const ics = icsFor(timezone, { date, time: '08:00', end: '08:45' })
    assert.ok(ics.includes(`\r\nDTSTART:${start}\r\n`), `${timezone} ${date}`)
    assert.doesNotMatch(ics, /TZID/)
  }
})

test('.ics の長い行は、文字を壊さず75オクテット以内で折り返す', () => {
  const ics = icsFor('Asia/Tokyo', { serviceName: '肩こり・腰痛のための鍼灸施術'.repeat(6) })
  const lines = ics.split('\r\n')
  assert.deepEqual(
    lines.filter((line) => Buffer.byteLength(line) > 75),
    [],
  )
  assert.doesNotMatch(ics, /\uFFFD/)
  // 受け取る側が折り返しを戻すと、元の内容になる。
  const unfolded = ics.replaceAll('\r\n ', '')
  assert.ok(
    unfolded.includes(`キャンセルURL: https://clinic.example/#cancel?token=${booking.cancelToken}`),
  )
  assert.ok(unfolded.includes('肩こり・腰痛のための鍼灸施術'.repeat(6)))
})
