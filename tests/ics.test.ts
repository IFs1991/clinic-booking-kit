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

test('キャンセル URL・控えテキスト・RFC 5545 準拠 .ics を生成する', () => {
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
  assert.match(ics, /DTSTART;TZID=Asia\/Tokyo:20270201T100000\r\n/)
  assert.match(ics, /DTEND;TZID=Asia\/Tokyo:20270201T104500\r\n/)
  assert.match(ics, /SUMMARY:こもれび鍼灸院 - 鍼灸施術\\; 特別\\,コース\r\n/)
  assert.match(ics, /DESCRIPTION:予約番号: #AB12CD34EF\\n/)
  assert.match(ics, /END:VCALENDAR\r\n$/)
})
