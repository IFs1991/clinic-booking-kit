import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BookingError, scheduleFor, validateDate, type Booking, type Clinic } from '../src/booking.ts'

// 受講者が clinic.json を編集しても、テストの条件は変わらない。
const monday = '2027-02-01'
const config: Clinic = {
  name: 'テスト鍼灸院',
  hours: [['09:00', '12:00'], ['13:00', '18:00']],
  closedWeekdays: [0],
  stepMinutes: 30,
  services: [
    { id: 'first', name: '初めての方', minutes: 60, price: 7500 },
    { id: 'regular', name: '鍼灸施術', minutes: 45, price: 5500 },
    { id: 'short', name: 'ポイント施術', minutes: 30, price: 3800 },
  ],
}
const clock = () => new Date('2027-01-31T15:05:00Z')
const schedule = scheduleFor(config, clock)
const hasStatus = (status: number) => (err: unknown) =>
  err instanceof BookingError && err.status === status
function quoteFor(id: string, source = schedule) {
  const service = source.info().services.find(s => s.id === id)
  assert.ok(service)
  return service.quote
}

test('確認後に料金・所要時間・名前が変わるかメニューが削除されたら再確認を求める', () => {
  const quote = quoteFor('first')
  for (const change of [{ price: 8500 }, { minutes: 75 }, { name: '初回相談込み' }]) {
    const updated = { ...config.services[0], ...change }
    const next = scheduleFor({ ...config, services: [updated] }, clock)
    assert.throws(() => next.prepare(monday, '10:00', 'first', quote), hasStatus(409))
    const booking = next.prepare(monday, '10:00', 'first', quoteFor('first', next))
    assert.equal(booking.price, updated.price)
    assert.equal(booking.serviceName, updated.name)
    assert.equal(booking.end, updated.minutes === 75 ? '11:15' : '11:00')
  }
  const removed = scheduleFor({ ...config, services: config.services.slice(1) }, clock)
  assert.throws(() => removed.prepare(monday, '10:00', 'first', quote), hasStatus(409))
  assert.throws(() => schedule.prepare(monday, '10:00', 'regular', quote), hasStatus(409))
})

test('メニュー情報は公開項目だけを返し、表示順と内部メモは予約条件に含めない', () => {
  const first = { ...config.services[0], memo: '院内用', quote: '設定ファイルの値' }
  const next = scheduleFor({ ...config, services: [...config.services.slice(1), first] }, clock)
  const quote = quoteFor('first')
  assert.equal(typeof quote, 'string')
  assert.ok(quote.length > 0)
  assert.deepEqual(next.info().services.at(-1), { ...config.services[0], quote })
  assert.equal(next.prepare(monday, '10:00', 'first', quote).price, 7500)
})

test('日本時間の今日から14日間を表示し、日曜は休診にする', () => {
  const { today, days } = schedule.info()
  assert.equal(today, monday)
  assert.equal(days.length, 14)
  assert.deepEqual(days[0], { date: monday, open: true })
  assert.deepEqual(days[13], { date: '2027-02-14', open: false })
  assert.deepEqual(schedule.slots('2027-02-07', 'short', []), [])
  assert.throws(() => schedule.prepare('2027-02-07', '09:00', 'short', quoteFor('short')), hasStatus(400))
})

test('当日の過ぎた枠は表示しても予約できない', () => {
  const today = scheduleFor(config, () => new Date('2027-02-01T09:15:00+09:00'))
  const slots = today.slots(monday, 'short', [])
  assert.equal(slots.find(s => s.time === '09:00')?.available, false)
  assert.equal(slots.find(s => s.time === '09:30')?.available, true)
  assert.throws(() => today.prepare(monday, '09:00', 'short', quoteFor('short')), hasStatus(409))
})

test('昼休みや閉院時刻をまたぐ施術は予約不可。終了がちょうど境界なら予約可', () => {
  for (const time of ['11:30', '12:00', '12:30', '17:30']) {
    assert.ok(!schedule.slots(monday, 'regular', []).some(s => s.time === time && s.available))
    assert.throws(() => schedule.prepare(monday, time, 'regular', quoteFor('regular')), hasStatus(400))
  }
  assert.equal(schedule.prepare(monday, '11:30', 'short', quoteFor('short')).end, '12:00')
  assert.equal(schedule.prepare(monday, '17:00', 'first', quoteFor('first')).end, '18:00')
})

test('予約の期間外・不正時刻・未登録メニューを拒否する', () => {
  for (const date of ['2027-01-31', '2027-02-15', '2027-2-2']) {
    assert.throws(() => schedule.prepare(date, '10:00', 'short', quoteFor('short')), hasStatus(400))
  }
  for (const time of ['09:15', '10:60', '24:00', '9:00']) {
    assert.throws(() => schedule.prepare(monday, time, 'short', quoteFor('short')), hasStatus(400))
  }
  assert.throws(() => schedule.slots(monday, 'unknown', []), hasStatus(400))
})

test('台帳では実在する過去の日付も許可し、不正な日付は拒否する', () => {
  validateDate('2024-02-29')
  for (const date of ['2027-02-29', '2027-2-1', '0000-02-01', '', '2027-02-01T00:00:00Z']) {
    assert.throws(() => validateDate(date), hasStatus(400))
  }
})

test('終了・料金・名称はサーバー側のメニューから計算する', () => {
  assert.deepEqual(schedule.prepare(monday, '10:00', 'regular', quoteFor('regular')), {
    date: monday, time: '10:00', end: '10:45', serviceId: 'regular', serviceName: '鍼灸施術', price: 5500,
  })
})

test('異なるメニューでも重なる枠を隠す。隣接・取消済み・別日の予約は妨げない', () => {
  const existing: Booking = {
    id: 'a', code: 'ABC', status: 'booked', ...schedule.prepare(monday, '10:00', 'regular', quoteFor('regular')),
  }
  const available = (time: string, serviceId: string, b = existing) =>
    schedule.slots(monday, serviceId, [b]).find(s => s.time === time)?.available
  assert.equal(available('09:30', 'first'), false)
  assert.equal(available('10:30', 'short'), false)
  assert.equal(available('09:30', 'short'), true)
  assert.equal(available('11:00', 'short'), true)
  assert.equal(available('10:00', 'short', { ...existing, status: 'cancelled' }), true)
  assert.equal(available('10:00', 'short', { ...existing, date: '2027-02-02' }), true)
})

test('メニューを短縮しても既存の予約は元の終了時刻まで枠を確保する', () => {
  const existing: Booking = {
    id: 'b', code: 'DEF', status: 'booked', ...schedule.prepare(monday, '10:00', 'first', quoteFor('first')),
  }
  const next = scheduleFor({ ...config, services: [{ ...config.services[0], minutes: 30 }] }, clock)
  assert.equal(next.slots(monday, 'first', [existing]).find(s => s.time === '10:30')?.available, false)
  assert.equal(next.prepare(monday, '11:00', 'first', quoteFor('first', next)).end, '11:30')
})

test('設定の矛盾とDBの列に収まらないメニューは起動時に拒否する', () => {
  assert.throws(() => scheduleFor({ ...config, stepMinutes: 0 }))
  assert.throws(() => scheduleFor({ ...config, hours: [['09:00', '12:00'], ['11:00', '17:00']] }))
  assert.throws(() => scheduleFor({ ...config, services: [config.services[0], config.services[0]] }))
  for (const value of [{ id: 'x'.repeat(65) }, { name: '院'.repeat(121) }, { price: 2_147_483_648 }]) {
    assert.throws(() => scheduleFor({ ...config, services: [{ ...config.services[0], ...value }] }))
  }
})
