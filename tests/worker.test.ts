import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import config from '../clinic.json' with { type: 'json' }
import { credentialMessage } from '../src/access.ts'
import { DEFAULT_WORKSPACE_ID } from '../src/auth.ts'
import { scheduleFor } from '../src/booking.ts'
import type { Send } from '../src/supabase.ts'
import { handle, type WorkerBindings } from '../src/worker.ts'

const origin = 'https://booking.example'
const adminToken = 'test-admin-token-0123456789abcdef'
const workshop = {
  key: randomBytes(32).toString('hex'),
  seats: 10,
  disabled: [] as number[],
  expiresAt: '2027-02-02T00:00:00.000Z',
}
const allow = { limit: async () => ({ success: true }) }
const deny = { limit: async () => ({ success: false }) }

const publicEnv: WorkerBindings = {
  AUTH_MODE: 'public',
  ADMIN_API_TOKEN: adminToken,
  SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
  SUPABASE_SECRET_KEY: 'sb_secret_fake_for_tests_123456',
  AUTH_LIMIT: allow,
  READ_LIMIT: allow,
  WRITE_LIMIT: allow,
  ASSETS: { fetch: async () => new Response('booking page') },
}

const workshopEnv: WorkerBindings = {
  AUTH_MODE: 'workshop',
  WORKSHOP_ACCESS: JSON.stringify(workshop),
  SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
  SUPABASE_SECRET_KEY: 'sb_secret_fake_for_tests_123456',
  AUTH_LIMIT: allow,
  READ_LIMIT: allow,
  WRITE_LIMIT: allow,
  ASSETS: { fetch: async () => new Response('workshop page') },
}

const now = () => new Date('2027-02-01T00:00:00+09:00')
const offline = () => {
  throw new Error('このテストではDBを呼び出しません')
}

function workshopReq(path: string, data?: object, name = 'seat001') {
  const pass = createHmac('sha256', workshop.key)
    .update(credentialMessage(name, workshop.expiresAt))
    .digest('base64url')
  const Authorization = `Basic ${btoa(`${name}:${pass}`)}`
  return new Request(
    origin + path,
    data
      ? {
          method: 'POST',
          body: JSON.stringify(data),
          headers: {
            Authorization,
            Origin: origin,
            'Content-Type': 'application/json',
            'X-Clinic-Request': '1',
          },
        }
      : { headers: { Authorization } },
  )
}

function exampleBooking() {
  const schedule = scheduleFor(config, now)
  const { days, services } = schedule.info()
  const day = days.find((d) => d.open)
  assert.ok(day)
  const service = services[0]
  const slot = schedule.slots(day.date, service.id, []).find((t) => t.available)
  assert.ok(slot)
  const body = {
    date: day.date,
    time: slot.time,
    serviceId: service.id,
    quote: service.quote,
    customerName: '予約 太郎',
    customerContact: 'taro@example.com',
  }
  return { schedule, day, service, slot, body }
}

test('public モード: health / OpenAPI / llms.txt / clinic を公開し管理ルートは Bearer 必須', async () => {
  const health = await handle(new Request(`${origin}/api/health`), publicEnv, {
    send: offline,
    now,
  })
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), {
    ok: true,
    service: 'clinic-booking-kit',
    version: '0.6.0',
    authMode: 'public',
    timezone: 'Asia/Tokyo',
  })

  const spec = await handle(new Request(`${origin}/api/openapi.json`), publicEnv, {
    send: offline,
    now,
  })
  assert.equal(spec.status, 200)
  const specJson = (await spec.json()) as { openapi: string; paths: Record<string, unknown> }
  assert.equal(specJson.openapi, '3.1.0')
  assert.ok('/api/mcp' in specJson.paths)

  const llms = await handle(new Request(`${origin}/llms.txt`), publicEnv, { send: offline, now })
  assert.equal(llms.status, 200)
  assert.match(await llms.text(), /POST .*\/api\/mcp|\/api\/mcp/)

  const clinicRes = await handle(new Request(`${origin}/api/clinic`), publicEnv, {
    send: offline,
    now,
  })
  assert.equal(clinicRes.status, 200)
  const clinicText = await clinicRes.text()
  const dbSecret = publicEnv.SUPABASE_SECRET_KEY ?? ''
  assert.ok(!clinicText.includes(adminToken) && !clinicText.includes(dbSecret))

  // Admin ledger blocked without Bearer token or with wrong token
  assert.equal(
    (
      await handle(new Request(`${origin}/api/admin/bookings?date=2027-02-01`), publicEnv, {
        send: offline,
        now,
      })
    ).status,
    401,
  )
  assert.equal(
    (
      await handle(
        new Request(`${origin}/api/admin/bookings?date=2027-02-01`, {
          headers: { Authorization: 'Bearer wrong-token-value' },
        }),
        publicEnv,
        { send: offline, now },
      )
    ).status,
    401,
  )
})

test('public モード: 非ブラウザ(Origin なし)の予約作成・Webhook 署名・JWT 接続先・ALLOWED_ORIGINS', async () => {
  const { day, service, slot, body } = exampleBooking()
  const bookingId = '00000000-0000-4000-8000-000000000010'
  const webhookCalls: { url: string; signature: string | null; body: string }[] = []
  const pending: Promise<unknown>[] = []

  const localJwtEnv: WorkerBindings = {
    ...publicEnv,
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_SECRET_KEY: 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.signaturevalue123',
    WEBHOOK_URL: 'https://hooks.example/clinic',
    WEBHOOK_SECRET: 'hook-secret-123456',
    ALLOWED_ORIGINS: 'https://partner.example',
  }

  const send = async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    if (url === 'https://hooks.example/clinic') {
      webhookCalls.push({
        url,
        signature: headers.get('X-Clinic-Signature'),
        body: String(init.body),
      })
      return new Response('ok', { status: 200 })
    }
    assert.equal(headers.get('apikey'), localJwtEnv.SUPABASE_SECRET_KEY)
    assert.equal(headers.get('Authorization'), `Bearer ${localJwtEnv.SUPABASE_SECRET_KEY}`)
    return Response.json([
      {
        id: bookingId,
        workspace_id: DEFAULT_WORKSPACE_ID,
        code: '123456789A',
        date: day.date,
        start_time: `${slot.time}:00`,
        end_time: `${slot.end}:00`,
        service_id: service.id,
        service_name: service.name,
        price: service.price,
        status: 'booked',
        replayed: false,
      },
    ])
  }

  // Non-browser AI agent request (no Origin header, mixed-case Content-Type with charset)
  const agentReq = new Request(`${origin}/api/bookings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'Application/JSON ; charset=utf-8',
      'Idempotency-Key': 'agent-001',
    },
    body: JSON.stringify({ ...body, customerName: 'AI User' }),
  })
  const res = await handle(agentReq, localJwtEnv, {
    send,
    now,
    waitUntil: (p) => {
      pending.push(p)
    },
  })
  assert.equal(res.status, 201)
  const created = (await res.json()) as { id: string; cancelToken?: string }
  assert.equal(created.id, bookingId)
  assert.ok(typeof created.cancelToken === 'string' && created.cancelToken.length >= 32)
  await Promise.all(pending)
  assert.equal(webhookCalls.length, 1)
  const expectedSig =
    'sha256=' +
    createHmac('sha256', 'hook-secret-123456').update(webhookCalls[0].body).digest('hex')
  assert.equal(webhookCalls[0].signature, expectedSig)

  // Disallowed browser Origin rejected with 403; allowed Origin passes
  const badOrigin = new Request(`${origin}/api/bookings`, {
    method: 'POST',
    headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal((await handle(badOrigin, localJwtEnv, { send: offline, now })).status, 403)
})

test('UUID の再送キーは平文で DB に渡さず、秘密鍵が変われば別のキーとして扱う', async () => {
  const { body } = exampleBooking()
  const key = crypto.randomUUID()
  const storedKey = async (secret: string) => {
    let stored: unknown
    const req = new Request(`${origin}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body),
    })
    const send = async (_url: string, init: RequestInit) => {
      stored = (JSON.parse(String(init.body)) as Record<string, unknown>).p_idempotency_key
      return Response.json([])
    }
    await handle(req, { ...publicEnv, SUPABASE_SECRET_KEY: secret }, { send, now })
    assert.ok(typeof stored === 'string' && stored.length <= 128)
    return stored
  }
  const first = await storedKey('sb_secret_fake_for_tests_AAAAAA')
  assert.ok(!first.includes(key))
  assert.equal(await storedKey('sb_secret_fake_for_tests_AAAAAA'), first)
  // 一致した再送には、必ず保存済みハッシュと対応するトークンを返せる。
  assert.notEqual(await storedKey('sb_secret_fake_for_tests_BBBBBB'), first)
})

test('public モード: 認証の試行上限に達したら、正しい管理者トークンでも 429 を返す', async () => {
  const exhausted = { ...publicEnv, AUTH_LIMIT: deny }
  const withToken = new Request(`${origin}/api/clinic`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  const limited = await handle(withToken, exhausted, { send: offline, now })
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('Retry-After'), '60')

  // 認証ヘッダーのない一般の予約客は影響を受けない。
  const visitor = new Request(`${origin}/api/clinic`)
  assert.equal((await handle(visitor, exhausted, { send: offline, now })).status, 200)
})

test('workshop モード: 個別認証、期限切れ、CSRF 防御、レート制限を検証する', async () => {
  for (const path of ['/', '/api/clinic', '/api/admin/bookings?date=2027-02-01']) {
    assert.equal(
      (await handle(new Request(origin + path), workshopEnv, { send: offline, now })).status,
      401,
    )
    assert.equal(
      (
        await handle(workshopReq(path), workshopEnv, {
          send: offline,
          now: () => new Date(workshop.expiresAt),
        })
      ).status,
      403,
    )
  }

  const page = await handle(workshopReq('/'), workshopEnv, { send: offline, now })
  assert.equal(await page.text(), 'workshop page')
  assert.match(page.headers.get('Cache-Control') ?? '', /no-store/)

  // Cross-origin POST rejected in workshop mode
  const cross = workshopReq('/api/admin/bookings/cancel', {
    id: '00000000-0000-4000-8000-000000000010',
  })
  cross.headers.set('Origin', 'https://other.example')
  assert.equal((await handle(cross, workshopEnv, { send: offline, now })).status, 403)

  // Rate limit returns 429 + RATE_LIMITED + Retry-After
  const blocked = { ...workshopEnv, AUTH_LIMIT: deny, READ_LIMIT: deny, WRITE_LIMIT: deny }
  const limited = await handle(workshopReq('/api/clinic'), blocked, { send: offline, now })
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('Retry-After'), '60')
  assert.equal(((await limited.json()) as { code: string }).code, 'RATE_LIMITED')
})

test('config DI と stale quote / 過大入力 / 502 エラー時の構造化エラー応答を確認する', async () => {
  const { body, service } = exampleBooking()
  const modifiedConfig = {
    ...config,
    services: [{ ...config.services[0], price: service.price + 500 }, ...config.services.slice(1)],
  }
  const stale = await handle(
    new Request(`${origin}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    publicEnv,
    { send: offline, now, config: modifiedConfig },
  )
  assert.equal(stale.status, 409)
  assert.equal(((await stale.json()) as { code: string }).code, 'QUOTE_STALE')

  // Payload > 4096 bytes rejected with 413
  const huge = await handle(
    new Request(`${origin}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, notes: 'a'.repeat(4200) }),
    }),
    publicEnv,
    { send: offline, now },
  )
  assert.equal(huge.status, 413)
  assert.equal(((await huge.json()) as { code: string }).code, 'PAYLOAD_TOO_LARGE')

  // Upstream 500 maps to 502 UPSTREAM_ERROR without leaking upstream message
  const upstreamErr = await handle(
    new Request(`${origin}/api/slots?date=${body.date}&serviceId=${body.serviceId}`),
    publicEnv,
    {
      send: async () => Response.json({ message: 'secret postgres stack' }, { status: 500 }),
      now,
    },
  )
  assert.equal(upstreamErr.status, 502)
  const errText = await upstreamErr.text()
  assert.ok(!errText.includes('secret'))
  assert.equal((JSON.parse(errText) as { code: string }).code, 'UPSTREAM_ERROR')
})

test('必須の顧客項目がない予約は、REST でも MCP でも DB に書き込まず 400 で断る', async () => {
  const { customerName: _name, customerContact: _contact, ...body } = exampleBooking().body
  const options = {
    now,
    config: { ...config, requiredCustomerFields: ['customerName', 'customerContact'] },
  }
  const post = (path: string, data: object, send: Send = offline) =>
    handle(
      new Request(`${origin}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      }),
      publicEnv,
      { ...options, send },
    )
  const mcp = (args: object) =>
    post('/api/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'create_booking', arguments: args },
    })

  const name = { customerName: '予約 花子' }
  const contact = { customerContact: 'hanako@example.com' }
  for (const [customer, missing] of [
    [{}, /お名前.*ご連絡先/],
    [name, /ご連絡先/],
    [contact, /お名前/],
    [{ ...name, customerContact: ' 　' }, /ご連絡先/],
  ] as const) {
    const rest = await post('/api/bookings', { ...body, ...customer })
    assert.equal(rest.status, 400)
    const error = (await rest.json()) as { error: string; code: string }
    assert.equal(error.code, 'VALIDATION_ERROR')
    assert.match(error.error, missing)

    const tool = (await (await mcp({ ...body, ...customer })).json()) as {
      result: { isError?: boolean; structuredContent: unknown }
    }
    assert.equal(tool.result.isError, true)
    assert.deepEqual(tool.result.structuredContent, { ...error, status: 400 })
  }

  // 必須項目がそろっていれば DB まで進む。
  let saved: Record<string, unknown> = {}
  await post('/api/bookings', { ...body, ...name, ...contact }, async (_url, init) => {
    saved = JSON.parse(String(init.body)) as Record<string, unknown>
    return Response.json([])
  })
  assert.equal(saved.p_customer_name, name.customerName)
  assert.equal(saved.p_customer_contact, contact.customerContact)
})

test('存在しないメニューの空き照会は、DBを呼び出さずに 400 を返す', async () => {
  for (const path of [
    '/api/availability?serviceId=unknown',
    '/api/slots?date=2027-02-01&serviceId=unknown',
  ]) {
    const res = await handle(new Request(origin + path), publicEnv, { send: offline, now })
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { code: string }).code, 'VALIDATION_ERROR')
  }
})

test('ALLOWED_FRAME_ANCESTORS: public HTML のみ有効なオリジンの iframe 埋め込みを許可する', async () => {
  // Default: strict clickjacking protection
  const defaultPage = await handle(new Request(`${origin}/`), publicEnv, { send: offline, now })
  assert.equal(defaultPage.headers.get('X-Frame-Options'), 'DENY')
  assert.match(defaultPage.headers.get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/)

  // Opt-in valid origins (malformed / wildcard / path entries ignored)
  const embedEnv: WorkerBindings = {
    ...publicEnv,
    ALLOWED_FRAME_ANCESTORS:
      'https://clinic.example, http://127.0.0.1:3000 https://bad.example/path * http://insecure.example',
  }
  const embedPage = await handle(new Request(`${origin}/?embed=1`), embedEnv, {
    send: offline,
    now,
  })
  assert.equal(embedPage.headers.get('X-Frame-Options'), null)
  assert.match(
    embedPage.headers.get('Content-Security-Policy') ?? '',
    /frame-ancestors 'self' https:\/\/clinic\.example http:\/\/127\.0\.0\.1:3000;/,
  )

  // API endpoints always stay unframeable even when ALLOWED_FRAME_ANCESTORS is set
  const apiRes = await handle(new Request(`${origin}/api/clinic`), embedEnv, {
    send: offline,
    now,
  })
  assert.equal(apiRes.headers.get('X-Frame-Options'), 'DENY')
  assert.match(apiRes.headers.get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/)

  // Workshop mode always stays unframeable
  const workshopEmbed = await handle(
    workshopReq('/'),
    { ...workshopEnv, ALLOWED_FRAME_ANCESTORS: 'https://clinic.example' },
    { send: offline, now },
  )
  assert.equal(workshopEmbed.headers.get('X-Frame-Options'), 'DENY')
  assert.match(workshopEmbed.headers.get('Content-Security-Policy') ?? '', /frame-ancestors 'none'/)
})

const partner = 'https://partner.example'
const corsEnv: WorkerBindings = { ...publicEnv, ALLOWED_ORIGINS: partner }
const preflight = (path: string, from = partner, env = corsEnv) =>
  handle(
    new Request(origin + path, {
      method: 'OPTIONS',
      headers: {
        Origin: from,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,idempotency-key',
      },
    }),
    env,
    { send: offline, now },
  )

test('ALLOWED_ORIGINS: 許可したサイトの事前確認にだけ、公開予約 API の利用を認める', async () => {
  for (const path of ['/api/bookings', '/api/bookings/cancel', '/api/mcp']) {
    const res = await preflight(path)
    assert.equal(res.status, 204)
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), partner)
    assert.match(res.headers.get('Access-Control-Allow-Methods') ?? '', /POST/)
    const allowed = res.headers.get('Access-Control-Allow-Headers')?.toLowerCase() ?? ''
    assert.match(allowed, /content-type/)
    assert.match(allowed, /idempotency-key/)
    // 管理者トークンは別サイトから送らせない。
    assert.doesNotMatch(allowed, /authorization|\*/)
    assert.equal(res.headers.get('Access-Control-Allow-Credentials'), null)
  }

  const rejected = [
    await preflight('/api/bookings', 'https://evil.example'),
    await preflight('/api/bookings', partner, publicEnv),
    await preflight('/api/admin/bookings'),
    await preflight('/api/admin/bookings/cancel'),
    await preflight('/api/bookings', partner, { ...workshopEnv, ALLOWED_ORIGINS: partner }),
  ]
  for (const res of rejected) {
    assert.ok(res.status >= 400)
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null)
  }
})

test('ALLOWED_ORIGINS: 許可したサイトは、エラーも含めて公開予約 API の応答を読める', async () => {
  const { body } = exampleBooking()
  const call = (path: string, init: RequestInit = {}, from = partner, env = corsEnv) =>
    handle(
      new Request(origin + path, {
        ...init,
        headers: { Origin: from, 'Content-Type': 'application/json', ...init.headers },
      }),
      env,
      { send: offline, now },
    )
  const post = (data: object) => ({ method: 'POST', body: JSON.stringify(data) })
  const readable = (res: Response) => res.headers.get('Access-Control-Allow-Origin')

  const limited = { ...corsEnv, READ_LIMIT: deny }
  const responses: [number, Response][] = [
    [200, await call('/api/clinic')],
    [400, await call('/api/bookings', post({}))],
    [409, await call('/api/bookings', post({ ...body, quote: 'outdated' }))],
    [429, await call('/api/clinic', {}, partner, limited)],
    [200, await call('/api/mcp', post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))],
    [202, await call('/api/mcp', post({ jsonrpc: '2.0', method: 'notifications/initialized' }))],
  ]
  for (const [status, res] of responses) {
    assert.equal(res.status, status)
    assert.equal(readable(res), partner)
    assert.equal(res.headers.get('Vary'), 'Origin')
    // 再試行までの秒数と、再送だったかどうかも読めるようにする。
    const exposed = res.headers.get('Access-Control-Expose-Headers') ?? ''
    assert.match(exposed, /Retry-After/)
    assert.match(exposed, /Idempotent-Replayed/)
  }

  const admin = { headers: { Authorization: `Bearer ${adminToken}` } }
  for (const res of [
    await call('/api/clinic', {}, 'https://evil.example'),
    await call('/api/clinic', {}, partner, publicEnv),
    await call('/api/admin/bookings?date=2027-02-01', admin),
    await call('/api/admin/bookings?date=2027-02-01'),
    await call('/'),
  ]) {
    assert.equal(readable(res), null)
  }
})

test('ALLOWED_ORIGINS: 末尾のスラッシュや大文字は吸収し、不正な指定は許可しない', async () => {
  const allows = async (setting: string, from: string) =>
    (await preflight('/api/bookings', from, { ...publicEnv, ALLOWED_ORIGINS: setting })).status ===
    204
  assert.ok(await allows('https://partner.example/', partner))
  assert.ok(await allows('https://Partner.example', partner))
  assert.ok(await allows('https://other.example, https://partner.example', partner))
  assert.ok(await allows('http://localhost:3000', 'http://localhost:3000'))

  assert.ok(!(await allows('*', partner)))
  assert.ok(!(await allows('https://*.example', partner)))
  assert.ok(!(await allows('https://partner.example/booking', partner)))
  assert.ok(!(await allows('http://partner.example', 'http://partner.example')))
  // sandbox 付き iframe などは、どのサイトでも Origin: null を名乗れる。
  assert.ok(!(await allows('null', 'null')))
})

test('MCP: ストリームに対応しないので、GET と DELETE には 405 を返す', async () => {
  for (const method of ['GET', 'DELETE']) {
    const res = await handle(new Request(`${origin}/api/mcp`, { method }), publicEnv, {
      send: offline,
      now,
    })
    assert.equal(res.status, 405)
    assert.equal(res.headers.get('Allow'), 'POST')
    assert.equal(((await res.json()) as { code: string }).code, 'METHOD_NOT_ALLOWED')
  }
})

test('MCP: バッチは順に処理し、途中で制限に達しても先に済んだ結果を返す', async () => {
  let remaining = 2
  const limited = {
    ...publicEnv,
    READ_LIMIT: { limit: async () => ({ success: remaining-- > 0 }) },
  }
  const post = async (payload: unknown, env = publicEnv) => {
    const req = new Request(`${origin}/api/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const res = await handle(req, env, { send: offline, now })
    const text = await res.text()
    return { status: res.status, data: text ? (JSON.parse(text) as unknown) : null }
  }
  const call = (id: number | undefined, method: string) => ({ jsonrpc: '2.0', id, method })
  type Reply = { id: number | null; result?: { tools?: unknown[] }; error?: { code: number } }

  const batch = await post([
    call(1, 'ping'),
    call(undefined, 'notifications/initialized'),
    call(2, 'tools/list'),
    { unexpected: true },
    call(3, 'unknown/method'),
    call(4, 'initialize'),
  ])
  assert.equal(batch.status, 200)
  const replies = batch.data as Reply[]
  assert.deepEqual(
    replies.map((reply) => [reply.id, reply.error?.code ?? 'ok']),
    [
      [1, 'ok'],
      [2, 'ok'],
      [null, -32600],
      [3, -32601],
      [4, -32600], // initialize はバッチに含めてはいけない。
    ],
  )
  assert.ok(replies[1]?.result?.tools?.length)

  // 予約の結果（cancelToken など）を失わないよう、制限はバッチ全体ではなく1件ずつの失敗にする。
  const partial = await post([call(1, 'ping'), call(2, 'ping'), call(3, 'ping')], limited)
  assert.equal(partial.status, 200)
  assert.deepEqual(
    (partial.data as Reply[]).map((reply) => [reply.id, reply.error?.code ?? 'ok']),
    [
      [1, 'ok'],
      [2, 'ok'],
      [3, -32000],
    ],
  )

  assert.deepEqual(await post([call(undefined, 'notifications/initialized')]), {
    status: 202,
    data: null,
  })
  const empty = await post([])
  assert.deepEqual([empty.status, (empty.data as Reply).error?.code], [400, -32600])
})
