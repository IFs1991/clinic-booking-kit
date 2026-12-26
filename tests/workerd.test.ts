// Node.js の fetch と workerd の fetch は受け付けるオプションが異なる。
// 本番と同じ workerd と cloudflare.config.ts の compatibilityDate で、外部通信まで動くことを確認する。
import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import { Miniflare, Response as WorkerdResponse } from 'miniflare'
import config from '../cloudflare.config.ts'
import { bundleBrowserEntry } from '../scripts/demo.ts'

const DB_ORIGIN = 'https://abcdefghijklmnopqrst.supabase.co'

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
    return WorkerdResponse.json([])
  })
  const res = await mf.dispatchFetch('http://localhost/api/availability?serviceId=short')
  assert.equal(res.status, 200)
  assert.deepEqual(calls, [`${DB_ORIGIN}/rest/v1/rpc/clinic_busy_range`])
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
