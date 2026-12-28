import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import config from '../clinic.json' with { type: 'json' }
import { createDatabase, localRpc } from '../scripts/local-db.ts'
import { DEFAULT_WORKSPACE_ID } from '../src/auth.ts'
import { scheduleFor } from '../src/booking.ts'
import type {
  Booking,
  ClinicInfo,
  CreatedBooking,
  DayAvailability,
  LedgerPage,
} from '../src/shared/types.ts'
import { handle, type WorkerBindings } from '../src/worker.ts'

async function database(t: TestContext) {
  const pg = await createDatabase()
  t.after(() => pg.close())
  return pg
}

/** 本番と同じ service_role の権限で、Worker から PGlite までを通す。管理操作には管理者トークンを付ける。 */
async function apiClient(t: TestContext, clinic: unknown = config) {
  const pg = await database(t)
  await pg.exec('set role service_role')
  const allow = { limit: async () => ({ success: true }) }
  const adminToken = 'integration-admin-token-123456'
  const env: WorkerBindings = {
    AUTH_MODE: 'public',
    ADMIN_API_TOKEN: adminToken,
    SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
    SUPABASE_SECRET_KEY: 'sb_secret_fixture_not_a_real_key_123',
    AUTH_LIMIT: allow,
    READ_LIMIT: allow,
    WRITE_LIMIT: allow,
    ASSETS: { fetch: async () => new Response('ok') },
  }
  const client = {
    pg,
    now: new Date('2027-02-01T00:00:00+09:00'),
    get: (path: string) => call(path),
    post: (path: string, body: object, headers: Record<string, string> = {}) =>
      call(path, { method: 'POST', body: JSON.stringify(body), headers }),
  }
  async function call(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers)
    if (init.body) headers.set('Content-Type', 'application/json')
    if (path.startsWith('/api/admin/')) headers.set('Authorization', `Bearer ${adminToken}`)
    const response = await handle(
      new Request(`https://clinic.example${path}`, { ...init, headers }),
      env,
      { send: localRpc(pg), now: () => client.now, config: clinic },
    )
    const data: unknown = await response.json()
    return { status: response.status, data }
  }
  return client
}

test('PostgreSQLでRLS・権限、時間重複、冪等性、過去予約取消保護、ページングを検証する', async (t) => {
  const pg = await database(t)
  await pg.exec(readFileSync(new URL('./sql/booking.sql', import.meta.url), 'utf8'))
})

test('public モードで予約・ページネーション・過去予約キャンセル保護をDBまで結合検証する', async (t) => {
  const pg = await database(t)
  await pg.exec('set role service_role')
  const rpc = localRpc(pg)
  const allow = { limit: async () => ({ success: true }) }
  const adminToken = 'integration-admin-token-123456'
  const bindings: WorkerBindings = {
    AUTH_MODE: 'public',
    ADMIN_API_TOKEN: adminToken,
    SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
    SUPABASE_SECRET_KEY: 'sb_secret_fixture_not_a_real_key_123',
    AUTH_LIMIT: allow,
    READ_LIMIT: allow,
    WRITE_LIMIT: allow,
    ASSETS: { fetch: async () => new Response('ok') },
  }

  let currentNow = new Date('2027-02-01T08:00:00+09:00')
  const now = () => currentNow
  const schedule = scheduleFor(config, now)
  const service = schedule.info().services[2] // 30min short
  assert.ok(service)
  const origin = 'https://clinic.example'

  // Book 3 distinct slots on 2027-02-01
  const createdIds: string[] = []
  for (const time of ['09:00', '09:30', '10:00']) {
    const res = await handle(
      new Request(`${origin}/api/bookings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: '2027-02-01',
          time,
          serviceId: service.id,
          quote: service.quote,
          customerName: '予約 太郎',
          customerContact: 'taro@example.com',
        }),
      }),
      bindings,
      { send: rpc, now },
    )
    assert.equal(res.status, 201)
    createdIds.push(((await res.json()) as { id: string }).id)
  }

  // Paginated admin ledger (limit=2, offset=0 then offset=2)
  const page1Res = await handle(
    new Request(`${origin}/api/admin/bookings?date=2027-02-01&limit=2&offset=0`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    }),
    bindings,
    { send: rpc, now },
  )
  assert.equal(page1Res.status, 200)
  const page1 = (await page1Res.json()) as { bookings: unknown[]; total: number; hasMore: boolean }
  assert.equal(page1.total, 3)
  assert.equal(page1.bookings.length, 2)
  assert.equal(page1.hasMore, true)

  const page2Res = await handle(
    new Request(`${origin}/api/admin/bookings?date=2027-02-01&limit=2&offset=2`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    }),
    bindings,
    { send: rpc, now },
  )
  const page2 = (await page2Res.json()) as { bookings: unknown[]; total: number; hasMore: boolean }
  assert.equal(page2.total, 3)
  assert.equal(page2.bookings.length, 1)
  assert.equal(page2.hasMore, false)

  // Advance time past 09:00 -> cancelling 09:00 booking is forbidden (409 PAST_BOOKING_CANCEL_FORBIDDEN)
  currentNow = new Date('2027-02-01T09:05:00+09:00')
  const pastCancel = await handle(
    new Request(`${origin}/api/admin/bookings/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: createdIds[0] }),
    }),
    bindings,
    { send: rpc, now },
  )
  assert.equal(pastCancel.status, 409)
  assert.equal(
    ((await pastCancel.json()) as { code: string }).code,
    'PAST_BOOKING_CANCEL_FORBIDDEN',
  )

  // Cancelling future 10:00 booking succeeds
  const futureCancel = await handle(
    new Request(`${origin}/api/admin/bookings/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: createdIds[2] }),
    }),
    bindings,
    { send: rpc, now },
  )
  assert.equal(futureCancel.status, 200)
})

test('準備時間のあるメニューは、予約者には施術の終了時刻を、台帳には確保した時刻も示す', async (t) => {
  const client = await apiClient(t, {
    ...config,
    services: [{ ...config.services[0], minutes: 60, bufferMinutes: 15 }],
  })
  const { services } = (await client.get('/api/clinic')).data as ClinicInfo
  const booking = {
    date: '2027-02-01',
    time: '10:00',
    serviceId: services[0]?.id,
    quote: services[0]?.quote,
    customerName: '予約 太郎',
    customerContact: 'taro@example.com',
  }
  const key = { 'Idempotency-Key': crypto.randomUUID() }
  const created = await client.post('/api/bookings', booking, key)
  assert.equal(created.status, 201)
  const saved = created.data as CreatedBooking
  assert.equal(saved.end, '11:00')
  assert.equal('blockedUntil' in saved, false)
  const replayed = await client.post('/api/bookings', booking, key)
  assert.deepEqual([replayed.status, (replayed.data as Booking).end], [200, '11:00'])

  const ledger = (await client.get('/api/admin/bookings?date=2027-02-01')).data as LedgerPage
  assert.equal(ledger.bookings[0]?.end, '11:00')
  assert.equal(ledger.bookings[0]?.blockedUntil, '11:15')

  // 準備時間に重なる予約は、画面を通さず直接送っても DB が断る。
  const overlap = await client.post('/api/bookings', { ...booking, time: '09:00' })
  assert.deepEqual(
    [overlap.status, (overlap.data as { code: string }).code],
    [409, 'SLOT_CONFLICT'],
  )

  const cancelled = await client.post('/api/bookings/cancel', { cancelToken: saved.cancelToken })
  assert.deepEqual([cancelled.status, (cancelled.data as Booking).end], [200, '11:00'])
})

test('取消済みか開始時刻を過ぎた予約だけ、個人情報を削除できる', async (t) => {
  const client = await apiClient(t)
  const { services } = (await client.get('/api/clinic')).data as ClinicInfo
  const customer = {
    customerName: '予約 太郎',
    customerContact: 'taro@example.com',
    notes: '腰痛',
  }
  const book = async (time: string) => {
    const [, , service] = services
    const body = { date: '2027-02-01', time, serviceId: service?.id, quote: service?.quote }
    return (await client.post('/api/bookings', { ...body, ...customer })).data as CreatedBooking
  }
  const [past, upcoming] = [await book('09:00'), await book('10:00')]
  const erase = (id: string) => client.post('/api/admin/bookings/erase-customer', { id })
  client.now = new Date('2027-02-01T09:05:00+09:00')

  // これから来院する人の連絡先は、誤操作で失わないよう先にキャンセルを求める。
  const refused = await erase(upcoming.id)
  assert.deepEqual(
    [refused.status, (refused.data as { code: string }).code],
    [409, 'ACTIVE_BOOKING_ERASE_FORBIDDEN'],
  )
  await client.post('/api/admin/bookings/cancel', { id: upcoming.id })

  for (const { id } of [past, upcoming, past]) {
    const erased = await erase(id)
    assert.equal(erased.status, 200)
    assert.deepEqual(
      Object.keys(customer).filter((field) => field in (erased.data as object)),
      [],
    )
  }
  assert.equal((await erase('00000000-0000-4000-8000-000000000000')).status, 404)

  // 件数や売上の記録は残し、個人情報だけを DB から消す。
  await client.pg.exec('reset role')
  const { rows } = await client.pg.query(
    'select service_name, price, customer_name, customer_contact, notes from public.clinic_bookings',
  )
  const anonymous = { customer_name: null, customer_contact: null, notes: null }
  const record = { service_name: 'ポイント施術', price: 3800, ...anonymous }
  assert.deepEqual(rows, [record, record])
})

test('予約が1,000件を超えても、満員の日を空きありと案内しない', async (t) => {
  const client = await apiClient(t, {
    ...config,
    bookingWindowDays: 60,
    hours: [['09:00', '21:00']],
    closedWeekdays: [],
  })
  // 毎日 09:00〜21:00 を30分ずつ、60日分（1,440件）すべて埋める。
  await client.pg.exec(`
    reset role;
    insert into public.clinic_bookings
      (workspace_id, date, start_time, end_time, service_id, service_name, price)
    select '${DEFAULT_WORKSPACE_ID}', date '2027-02-01' + day, time '09:00' + slot * interval '30 minutes',
      time '09:30' + slot * interval '30 minutes', 'short', 'ポイント施術', 3800
    from generate_series(0, 59) day, generate_series(0, 23) slot;
    set role service_role;
  `)
  const { status, data } = await client.get('/api/availability?serviceId=short')
  assert.equal(status, 200)
  const days = data as DayAvailability[]
  assert.equal(days.length, 60)
  assert.deepEqual(
    days.filter((day) => day.availableCount > 0),
    [],
  )
})

test('workshop モード: 発行した2人分のログイン情報でWorkerからDBまで席分離を検証する', async (t) => {
  const pg = await database(t)
  await pg.exec('set role service_role')
  const root = mkdtempSync(join(tmpdir(), 'kit-integration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const script = (name: string) => fileURLToPath(new URL(`../scripts/${name}.ts`, import.meta.url))
  const env = { ...process.env, HOME: root, USERPROFILE: root }
  execFileSync(process.execPath, [script('seats'), '2', '24'], { env })
  const dir = join(root, 'clinic-booking-access')
  const [session] = readdirSync(dir)
  assert.ok(session)
  const folder = join(dir, session)
  const read = (name: string) => readFileSync(join(folder, `${name}.txt`), 'utf8')
  execFileSync(process.execPath, [script('worker-secrets')], {
    env: {
      ...env,
      RUNNER_TEMP: root,
      SUPABASE_PROJECT_REF: 'abcdefghijklmnopqrst',
      SUPABASE_SECRET_KEY: 'sb_secret_fixture_not_a_real_key_123',
      WORKSHOP_ACCESS: read('worker'),
    },
  })
  const secrets = JSON.parse(readFileSync(join(root, 'worker-secrets.json'), 'utf8')) as {
    SUPABASE_URL: string
    SUPABASE_SECRET_KEY: string
    WORKSHOP_ACCESS: string
  }
  const allow = { limit: async () => ({ success: true }) }
  const bindings: WorkerBindings = {
    AUTH_MODE: 'workshop',
    SUPABASE_URL: secrets.SUPABASE_URL,
    SUPABASE_SECRET_KEY: secrets.SUPABASE_SECRET_KEY,
    WORKSHOP_ACCESS: secrets.WORKSHOP_ACCESS,
    ASSETS: { fetch: async () => new Response('training page') },
    AUTH_LIMIT: allow,
    READ_LIMIT: allow,
    WRITE_LIMIT: allow,
  }
  const rpc = localRpc(pg)
  const instant = new Date()
  const now = () => instant
  const origin = 'https://workshop.example'
  const schedule = scheduleFor(config, now)
  const { days, services } = schedule.info()
  const day = days.slice(1).find((d) => d.open)
  assert.ok(day)
  const service = services[0]
  const slot = schedule.slots(day.date, service.id, []).find((s) => s.available)
  assert.ok(slot)
  const body = {
    date: day.date,
    time: slot.time,
    serviceId: service.id,
    quote: service.quote,
    customerName: '予約 太郎',
    customerContact: 'taro@example.com',
  }
  const ledger = `/api/admin/bookings?date=${day.date}`

  async function run(
    name: string,
    path: string,
    status: number,
    data?: typeof body | { id: string },
  ): Promise<unknown> {
    const pass = read(name).match(/パスワード\s+(\S+)/)?.[1]
    assert.ok(pass)
    const request = new Request(origin + path, {
      headers: {
        Authorization: `Basic ${btoa(`${name}:${pass}`)}`,
        Origin: origin,
        'X-Clinic-Request': '1',
        'Content-Type': 'application/json',
      },
      method: data ? 'POST' : 'GET',
      body: data ? JSON.stringify(data) : undefined,
    })
    const response = await handle(request, bindings, { send: rpc, now })
    assert.equal(response.status, status)
    return response.json()
  }

  const first = (await run('seat001', '/api/bookings', 201, body)) as { id: string }
  await run('seat001', '/api/bookings', 409, body)
  assert.equal(((await run('seat002', ledger, 200)) as { total: number }).total, 0)
  await run('seat002', '/api/admin/bookings/cancel', 404, { id: first.id })
  await run('seat002', '/api/bookings', 201, body)
  await run('seat001', '/api/admin/bookings/cancel', 200, { id: first.id })
  assert.equal(((await run('seat002', ledger, 200)) as { total: number }).total, 1)
  await run('seat001', '/api/bookings', 201, body)
})
