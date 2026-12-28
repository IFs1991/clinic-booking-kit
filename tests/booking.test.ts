import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BookingError,
  type BusySlot,
  type Clinic,
  type PreparedBooking,
  scheduleFor,
  validateDate,
} from '../src/booking.ts'

const monday = '2027-02-01'
const config: Clinic = {
  name: 'テスト鍼灸院',
  timezone: 'Asia/Tokyo',
  locale: 'ja-JP',
  currency: 'JPY',
  bookingWindowDays: 14,
  leadTimeMinutes: 0,
  hours: [
    ['09:00', '12:00'],
    ['13:00', '18:00'],
  ],
  closedWeekdays: [0],
  stepMinutes: 30,
  services: [
    { id: 'first', name: '初めての方', minutes: 60, price: 7500 },
    { id: 'regular', name: '鍼灸施術', minutes: 45, price: 5500 },
    { id: 'short', name: 'ポイント施術', minutes: 30, price: 3800 },
  ],
}
const clock = () => new Date('2027-01-31T15:05:00Z') // 2027-02-01 00:05 JST
const schedule = scheduleFor(config, clock)
const hasError = (status: number, code?: string) => (err: unknown) =>
  err instanceof BookingError && err.status === status && (code === undefined || err.code === code)

const reserved = ({ date, time, blockedUntil }: PreparedBooking): BusySlot => ({
  date,
  time,
  end: blockedUntil,
})

function quoteFor(id: string, source = schedule) {
  const service = source.info().services.find((s) => s.id === id)
  assert.ok(service)
  return service.quote
}

test('確認後に料金・所要時間・名前・バッファが変わるかメニューが削除されたら再確認を求める', () => {
  const quote = quoteFor('first')
  for (const change of [
    { price: 8500 },
    { minutes: 75 },
    { name: '初回相談込み' },
    { bufferMinutes: 15 },
  ]) {
    const updated = { ...config.services[0], ...change }
    const next = scheduleFor({ ...config, services: [updated] }, clock)
    assert.throws(() => next.prepare(monday, '10:00', 'first', quote), hasError(409, 'QUOTE_STALE'))
    const booking = next.prepare(monday, '10:00', 'first', quoteFor('first', next))
    assert.equal(booking.price, updated.price)
    assert.equal(booking.serviceName, updated.name)
    assert.equal(booking.end, updated.minutes === 75 ? '11:15' : '11:00')
  }
  const removed = scheduleFor({ ...config, services: config.services.slice(1) }, clock)
  assert.throws(
    () => removed.prepare(monday, '10:00', 'first', quote),
    hasError(409, 'QUOTE_STALE'),
  )
  assert.throws(
    () => schedule.prepare(monday, '10:00', 'regular', quote),
    hasError(409, 'QUOTE_STALE'),
  )
})

test('メニュー情報は公開項目だけを返し、表示順と内部メモは予約条件に含めない', () => {
  const first = { ...config.services[0], memo: '院内用' }
  const next = scheduleFor({ ...config, services: [...config.services.slice(1), first] }, clock)
  const quote = quoteFor('first')
  assert.equal(typeof quote, 'string')
  assert.ok(quote.length > 0)
  assert.deepEqual(next.info().services.at(-1), {
    ...config.services[0],
    bufferMinutes: 0,
    quote,
  })
  assert.equal(next.prepare(monday, '10:00', 'first', quote).price, 7500)
  assert.throws(
    () => scheduleFor({ ...config, services: [{ ...first, quote: '設定ファイルの値' }] }),
    /"quote"/,
  )
})

test('設定したタイムゾーンと受付日数でカレンダーと空き枠を計算する', () => {
  const { today, days, timezone, currency } = schedule.info()
  assert.equal(today, monday)
  assert.equal(timezone, 'Asia/Tokyo')
  assert.equal(currency, 'JPY')
  assert.equal(days.length, 14)
  assert.deepEqual(days[0], { date: monday, open: true })
  assert.deepEqual(days[13], { date: '2027-02-14', open: false })
  assert.deepEqual(schedule.slots('2027-02-07', 'short', []), [])
  assert.throws(
    () => schedule.prepare('2027-02-07', '09:00', 'short', quoteFor('short')),
    hasError(400, 'INVALID_SLOT'),
  )

  // New York (UTC-5 in Feb): 2027-02-01T02:00:00Z is still 2027-01-31 21:00 EST
  const ny = scheduleFor(
    {
      ...config,
      timezone: 'America/New_York',
      locale: 'en-US',
      currency: 'USD',
      bookingWindowDays: 21,
    },
    () => new Date('2027-02-01T02:00:00Z'),
  )
  assert.equal(ny.info().today, '2027-01-31')
  assert.equal(ny.info().days.length, 21)
  assert.deepEqual(ny.currentZonedNow(), { date: '2027-01-31', time: '21:00' })
})

test('臨時休診日（closedDates）と曜日別営業時間（weekdayHours）を反映する', () => {
  const custom = scheduleFor(
    {
      ...config,
      closedDates: ['2027-02-02'],
      weekdayHours: { '6': [['09:00', '13:00']] }, // Saturday morning only
    },
    clock,
  )
  assert.equal(custom.info().days.find((d) => d.date === '2027-02-02')?.open, false)
  assert.deepEqual(custom.slots('2027-02-02', 'short', []), [])
  assert.throws(
    () => custom.prepare('2027-02-02', '10:00', 'short', quoteFor('short', custom)),
    hasError(400, 'INVALID_SLOT'),
  )
  // Saturday 2027-02-06 ends at 13:00
  const satSlots = custom.slots('2027-02-06', 'short', [])
  assert.equal(satSlots.at(-1)?.time, '12:30')
  assert.equal(satSlots.at(-1)?.end, '13:00')
  assert.throws(
    () => custom.prepare('2027-02-06', '13:00', 'short', quoteFor('short', custom)),
    hasError(400, 'INVALID_SLOT'),
  )
})

test('受付締切リードタイム（leadTimeMinutes）と当日過去枠を拒否する', () => {
  const today = scheduleFor(
    { ...config, leadTimeMinutes: 60 },
    () => new Date('2027-02-01T09:15:00+09:00'),
  )
  const slots = today.slots(monday, 'short', [])
  assert.equal(slots.find((s) => s.time === '09:00')?.available, false)
  assert.equal(slots.find((s) => s.time === '09:30')?.available, false)
  assert.equal(slots.find((s) => s.time === '10:00')?.available, false)
  assert.equal(slots.find((s) => s.time === '10:30')?.available, true)
  assert.throws(
    () => today.prepare(monday, '10:00', 'short', quoteFor('short', today)),
    hasError(409, 'BOOKING_CUTOFF'),
  )
})

test('昼休みや閉院時刻をまたぐ施術は予約不可。終了がちょうど境界なら予約可', () => {
  for (const time of ['11:30', '12:00', '12:30', '17:30']) {
    assert.ok(!schedule.slots(monday, 'regular', []).some((s) => s.time === time && s.available))
    assert.throws(
      () => schedule.prepare(monday, time, 'regular', quoteFor('regular')),
      hasError(400, 'INVALID_SLOT'),
    )
  }
  assert.equal(schedule.prepare(monday, '11:30', 'short', quoteFor('short')).end, '12:00')
  assert.equal(schedule.prepare(monday, '17:00', 'first', quoteFor('first')).end, '18:00')
})

test('予約の期間外・不正時刻・未登録メニューを拒否する', () => {
  for (const date of ['2027-01-31', '2027-02-15', '2027-2-2']) {
    assert.throws(
      () => schedule.prepare(date, '10:00', 'short', quoteFor('short')),
      hasError(400, 'OUT_OF_BOOKING_WINDOW'),
    )
  }
  for (const time of ['09:15', '10:60', '24:00', '9:00']) {
    assert.throws(
      () => schedule.prepare(monday, time, 'short', quoteFor('short')),
      hasError(400, 'INVALID_SLOT'),
    )
  }
  assert.throws(() => schedule.slots(monday, 'unknown', []), hasError(400, 'VALIDATION_ERROR'))
})

test('台帳では実在する過去の日付も許可し、不正な日付は拒否する', () => {
  validateDate('2024-02-29')
  for (const date of ['2027-02-29', '2027-2-1', '0000-02-01', '', '2027-02-01T00:00:00Z']) {
    assert.throws(() => validateDate(date), hasError(400, 'INVALID_DATE'))
  }
})

test('availability() で受付期間全体の空き枠数と最初の空き時刻を一括計算できる', () => {
  const busy = [
    { date: monday, time: '09:00', end: '12:00' },
    { date: monday, time: '13:00', end: '18:00' },
  ]
  const summary = schedule.availability('short', busy)
  assert.equal(summary.length, 14)
  assert.deepEqual(summary[0], {
    date: monday,
    open: true,
    availableCount: 0,
    firstAvailableTime: null,
  })
  assert.equal(summary[1]?.date, '2027-02-02')
  assert.equal(summary[1]?.firstAvailableTime, '09:00')
  assert.ok((summary[1]?.availableCount ?? 0) > 0)
  // Sunday closed
  assert.deepEqual(summary[6], {
    date: '2027-02-07',
    open: false,
    availableCount: 0,
    firstAvailableTime: null,
  })
})

test('日付フォーマッタは高コストなので、空き状況の計算ごとに作り直さない', (t) => {
  schedule.availability('short', [])
  const formatters = t.mock.method(Intl, 'DateTimeFormat')
  schedule.availability('short', [])
  assert.equal(formatters.mock.callCount(), 0)
})

test('受付日数を増やしても、空き状況の計算でタイムゾーン変換の回数は増えない', (t) => {
  const conversions = t.mock.method(Intl.DateTimeFormat.prototype, 'formatToParts')
  const countFor = (bookingWindowDays: number) => {
    const target = scheduleFor({ ...config, bookingWindowDays }, clock)
    conversions.mock.resetCalls()
    target.availability('short', [])
    return conversions.mock.callCount()
  }
  assert.equal(countFor(90), countFor(14))
})

test('異なるメニューでも重なる枠を隠す。隣接・別日の予約は妨げない', () => {
  const existing = reserved(schedule.prepare(monday, '10:00', 'regular', quoteFor('regular')))
  const available = (time: string, serviceId: string, b = existing) =>
    schedule.slots(monday, serviceId, [b]).find((s) => s.time === time)?.available
  assert.equal(available('09:30', 'first'), false)
  assert.equal(available('10:30', 'short'), false)
  assert.equal(available('09:30', 'short'), true)
  assert.equal(available('11:00', 'short'), true)
  assert.equal(available('10:00', 'short', { ...existing, date: '2027-02-02' }), true)
})

test('施術後の準備時間は枠として確保するが、予約者に見せる終了時刻には含めない', () => {
  const services = [{ ...config.services[0], bufferMinutes: 15 }]
  const next = scheduleFor({ ...config, services }, clock)
  const busy = [{ date: monday, time: '13:00', end: '14:15' }]
  const slots = next.slots(monday, 'first', busy)
  const at = (time: string) => slots.find((slot) => slot.time === time)
  // 60分の施術なので 09:00 開始なら 10:00 終了。準備の15分は、続けて予約を入れられないことにだけ表れる。
  assert.deepEqual(at('09:00'), { time: '09:00', end: '10:00', available: true })
  assert.equal(at('14:00')?.available, false)
  assert.equal(at('14:30')?.available, true)
  // 11:00 開始は施術が 12:00 に終わっても、準備が昼休みにかかるので選択肢に出さない。
  assert.equal(at('11:00'), undefined)

  const booking = next.prepare(monday, '10:00', 'first', quoteFor('first', next))
  assert.equal(booking.end, '11:00')
  assert.equal(booking.blockedUntil, '11:15')
})

test('メニューを短縮しても既存の予約は元の終了時刻まで枠を確保する', () => {
  const existing = reserved(schedule.prepare(monday, '10:00', 'first', quoteFor('first')))
  const next = scheduleFor({ ...config, services: [{ ...config.services[0], minutes: 30 }] }, clock)
  assert.equal(
    next.slots(monday, 'first', [existing]).find((s) => s.time === '10:30')?.available,
    false,
  )
  assert.equal(next.prepare(monday, '11:00', 'first', quoteFor('first', next)).end, '11:30')
})

test('設定の矛盾とDBの列に収まらないメニューは起動時に拒否する', () => {
  assert.throws(() => scheduleFor({ ...config, stepMinutes: 0 }))
  assert.throws(() => scheduleFor({ ...config, timezone: 'Invalid/Zone' }))
  assert.throws(() => scheduleFor({ ...config, currency: 'yen' }))
  assert.throws(() => scheduleFor({ ...config, bookingWindowDays: 91 }))
  assert.throws(() => scheduleFor({ ...config, closedDates: ['2027-02-30'] }))
  assert.throws(() => scheduleFor({ ...config, weekdayHours: { '9': [['09:00', '12:00']] } }))
  assert.throws(() =>
    scheduleFor({
      ...config,
      hours: [
        ['09:00', '12:00'],
        ['11:00', '17:00'],
      ],
    }),
  )
  assert.throws(() =>
    scheduleFor({ ...config, services: [config.services[0], config.services[0]] }),
  )
  for (const value of [
    { id: 'x'.repeat(65) },
    { name: '院'.repeat(121) },
    { price: 2_147_483_648 },
  ]) {
    assert.throws(() => scheduleFor({ ...config, services: [{ ...config.services[0], ...value }] }))
  }
})

test('必須にする顧客項目を設定でき、省略時はすべて任意として公開する', () => {
  const requiredFor = (requiredCustomerFields?: unknown) =>
    scheduleFor({ ...config, requiredCustomerFields }, clock).info().requiredCustomerFields
  assert.deepEqual(requiredFor(), [])
  assert.deepEqual(requiredFor([]), [])
  assert.deepEqual(requiredFor(['customerContact']), ['customerContact'])
  assert.deepEqual(requiredFor(['customerName', 'customerContact']), [
    'customerName',
    'customerContact',
  ])
  // 書き間違いを見逃すと、必須にしたつもりで匿名予約を受け付けてしまう。
  for (const invalid of ['customerName', ['name'], ['notes'], [1], null, true]) {
    assert.throws(() => requiredFor(invalid), /requiredCustomerFields/)
  }
})

test('clinic.json の設定名を書き間違えたら、無視せずエラーにする', () => {
  // closedDates のつもりで書いた休診日が無視されると、休みの日に予約が入ってしまう。
  assert.throws(
    () => scheduleFor({ ...config, closedDate: ['2027-02-02'] }),
    /"closedDate".*closedDates/s,
  )
  assert.throws(
    () => scheduleFor({ ...config, leadTimeMinute: 60, ClosedDates: [] }),
    /"leadTimeMinute", "ClosedDates"/,
  )
  assert.doesNotThrow(() => scheduleFor({ ...config, $schema: './clinic.schema.json' }))
})

test('メニューの設定名を書き間違えたら、どのメニューかを示してエラーにする', () => {
  // bufferMinutes のつもりの準備時間が無視されると、施術の直後に次の予約が入ってしまう。
  const [first, second, third] = config.services
  assert.throws(
    () => scheduleFor({ ...config, services: [first, { ...second, buffer: 15 }, third] }),
    /services\[1\].*"buffer".*bufferMinutes/s,
  )
})
