// Node.js の fetch と workerd の fetch は受け付けるオプションが異なる。
// 本番と同じ workerd と cloudflare.config.ts の compatibilityDate で、外部通信まで動くことを確認する。
import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'
import { Miniflare, Response as WorkerdResponse } from 'miniflare'
import config from '../cloudflare.config.ts'
import { bundleBrowserEntry } from '../scripts/demo.ts'
import { DEFAULT_WORKSPACE_ID } from '../src/auth.ts'
import type { ClinicInfo, DayAvailability } from '../src/shared/types.ts'

const DB_ORIGIN = 'https://abcdefghijklmnopqrst.supabase.co'
const WEBHOOK_URL = 'https://hooks.example/clinic'

const NO_BUSY_SLOTS = [{ total_count: 0, slots: [] }]

type Outbound = (url: URL, body: string) => WorkerdResponse

const contents = await bundleBrowserEntry(
  fileURLToPath(new URL('../src/worker.ts', import.meta.url)),
)

function startWorker(t: TestContext, outbound: Outbound) {
  const { compatibilityDate, env } = config.worker
  const text = (value: string) => ({ type: 'text' as const, value })
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'clinic-booking-kit-test',
          compatibilityDate,
          manifest: {
            mainModule: 'worker.js',
            modules: { 'worker.js': { type: 'esm', contents } },
          },
          env: {
            AUTH_MODE: text('public'),
            ADMIN_API_TOKEN: text('workerd-test-admin-token-123456'),
            SUPABASE_URL: text(DB_ORIGIN),
            SUPABASE_SECRET_KEY: text('sb_secret_fake_for_tests_123456'),
            WEBHOOK_URL: text(WEBHOOK_URL),
            AUTH_LIMIT: env.AUTH_LIMIT,
            READ_LIMIT: env.READ_LIMIT,
            WRITE_LIMIT: env.WRITE_LIMIT,
          },
        },
        dev: {
          outboundService: {
            type: 'fetcher',
            handler: async (req) => outbound(new URL(req.url), await req.text()),
          },
        },
      },
    ],
  })
  t.after(() => mf.dispose())
  return mf
}

test('workerd 上の Worker が Supabase の RPC を呼び出して空き状況を返す', async (t) => {
  const calls: string[] = []
  const mf = startWorker(t, (url) => {
    calls.push(url.origin + url.pathname)
    return WorkerdResponse.json(NO_BUSY_SLOTS)
  })
  const res = await mf.dispatchFetch('http://localhost/api/availability?serviceId=short')
  assert.equal(res.status, 200)
  assert.deepEqual(calls, [`${DB_ORIGIN}/rest/v1/rpc/clinic_busy_slots`])
})

test('Supabase がリダイレクトを返しても追従せず、秘密鍵を別ホストへ送らない', async (t) => {
  const hosts: string[] = []
  const mf = startWorker(t, (url) => {
    hosts.push(url.origin)
    return url.origin === DB_ORIGIN
      ? new WorkerdResponse(null, { status: 307, headers: { Location: 'https://evil.example/' } })
      : WorkerdResponse.json([])
  })
  const res = await mf.dispatchFetch('http://localhost/api/availability?serviceId=short')
  assert.equal(res.status, 502)
  assert.deepEqual(hosts, [DB_ORIGIN])
})

test('workerd 上の Worker が予約作成を Webhook へ通知する', async (t) => {
  const events: string[] = []
  const mf = startWorker(t, (url, body) => {
    if (url.href === WEBHOOK_URL) {
      events.push((JSON.parse(body) as { event: string }).event)
      return new WorkerdResponse('ok')
    }
    if (!url.pathname.endsWith('/clinic_create_booking')) return WorkerdResponse.json(NO_BUSY_SLOTS)
    const p = JSON.parse(body) as Record<string, unknown>
    return WorkerdResponse.json([
      {
        id: '00000000-0000-4000-8000-000000000010',
        workspace_id: DEFAULT_WORKSPACE_ID,
        code: '123456789A',
        date: p.p_date,
        start_time: `${p.p_start_time}:00`,
        end_time: `${p.p_end_time}:00`,
        service_id: p.p_service_id,
        service_name: p.p_service_name,
        price: p.p_price,
        status: 'booked',
        replayed: false,
      },
    ])
  })
  const get = async (path: string) => (await mf.dispatchFetch(`http://localhost${path}`)).json()
  const [service] = ((await get('/api/clinic')) as ClinicInfo).services
  assert.ok(service)
  const days = (await get(`/api/availability?serviceId=${service.id}`)) as DayAvailability[]
  const day = days.slice(1).find((d) => d.firstAvailableTime)
  assert.ok(day)

  const res = await mf.dispatchFetch('http://localhost/api/bookings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({
      date: day.date,
      time: day.firstAvailableTime,
      serviceId: service.id,
      quote: service.quote,
      customerName: '予約 太郎',
      customerContact: 'taro@example.com',
    }),
  })
  assert.equal(res.status, 201)

  // 通知は waitUntil で応答後に送られるため、届くまで待つ。
  for (let i = 0; i < 60 && events.length === 0; i++) await sleep(50)
  assert.deepEqual(events, ['booking.created'])
})
