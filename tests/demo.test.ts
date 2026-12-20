import assert from 'node:assert/strict'
import { test } from 'node:test'
import config from '../clinic.json' with { type: 'json' }
import { createDemo, listen } from '../scripts/demo.ts'
import { scheduleFor } from '../src/booking.ts'

test('ローカル体験版で予約・冪等リトライ・セルフキャンセル・管理台帳・静的配信が動作する', async (t) => {
  const demo = await createDemo()
  t.after(() => demo.close())
  const server = await listen(demo.fetch)
  t.after(() => server.close())
  const { origin } = server

  const get = (path: string, admin = false) =>
    fetch(origin + path, {
      headers: admin ? { Authorization: `Bearer ${demo.adminToken}` } : {},
    })
  const post = (path: string, data: object, extraHeaders: Record<string, string> = {}) =>
    fetch(`${origin}/api/${path}`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-Clinic-Request': '1',
        ...extraHeaders,
      },
      body: JSON.stringify(data),
    })

  // Bundled app & public assets served; sensitive repo files blocked
  assert.match(await (await get('/')).text(), /id="review"/)
  assert.equal((await get('/web/app.ts')).status, 200)
  assert.equal((await get('/style.css')).status, 200)
  assert.equal((await get('/.dev.vars')).status, 404)
  assert.equal((await get('/scripts/demo.ts')).status, 404)
  assert.equal((await get('/api/health')).status, 200)
  assert.equal((await get('/api/openapi.json')).status, 200)
  assert.equal((await get('/llms.txt')).status, 200)

  const schedule = scheduleFor(config)
  const { days, services } = schedule.info()
  const day = days.slice(1).find((d) => d.open)
  const [service] = services
  assert.ok(day && service)
  const [slot] = schedule.slots(day.date, service.id, [])
  assert.ok(slot)

  // Availability returns full window in one request
  const availRes = await get(`/api/availability?serviceId=${service.id}`)
  assert.equal(availRes.status, 200)
  const avail = (await availRes.json()) as { date: string; availableCount: number }[]
  assert.equal(avail.length, days.length)

  const body = {
    date: day.date,
    time: slot.time,
    serviceId: service.id,
    quote: service.quote,
    customerName: '体験 太郎',
  }

  // Stale quote rejected
  assert.equal((await post('bookings', { ...body, quote: 'outdated' })).status, 409)

  // Admin ledger requires Bearer token
  assert.equal((await get(`/api/admin/bookings?date=${day.date}`)).status, 401)
  assert.deepEqual(await (await get(`/api/admin/bookings?date=${day.date}`, true)).json(), {
    bookings: [],
    total: 0,
    limit: 50,
    offset: 0,
    hasMore: false,
  })

  // Create booking with Idempotency-Key
  const res = await post('bookings', body, { 'Idempotency-Key': 'demo-req-1' })
  assert.equal(res.status, 201)
  const created = (await res.json()) as { id: string; cancelToken?: string }
  assert.ok(created.id && created.cancelToken)

  // Replay with same key returns 200 + Idempotent-Replayed header
  const replay = await post('bookings', body, { 'Idempotency-Key': 'demo-req-1' })
  assert.equal(replay.status, 200)
  assert.equal(replay.headers.get('Idempotent-Replayed'), 'true')
  assert.equal(((await replay.json()) as { id: string }).id, created.id)

  // Concurrent duplicate without same key returns 409
  assert.equal((await post('bookings', body)).status, 409)

  // Admin ledger sees customerName
  const ledger = (await (await get(`/api/admin/bookings?date=${day.date}`, true)).json()) as {
    total: number
    bookings: { id: string; customerName?: string }[]
  }
  assert.equal(ledger.total, 1)
  assert.equal(ledger.bookings[0]?.customerName, '体験 太郎')

  // Self-service cancel by cancelToken frees the slot
  assert.equal((await post('bookings/cancel', { cancelToken: created.cancelToken })).status, 200)

  // Rebook and cancel as admin
  const secondRes = await post('bookings', body)
  assert.equal(secondRes.status, 201)
  const second = (await secondRes.json()) as { id: string }
  assert.equal(
    (
      await post(
        'admin/bookings/cancel',
        { id: second.id },
        { Authorization: `Bearer ${demo.adminToken}` },
      )
    ).status,
    200,
  )
})
