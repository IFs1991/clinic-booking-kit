import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { URL } from 'node:url'
import { promisify } from 'node:util'
import baseConfig from '../clinic.json' with { type: 'json' }
import { browserScript, createDemo, listen } from '../scripts/demo.ts'
import type { ClinicInfo } from '../src/shared/types.ts'

function resolveBrowserPath(): string {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  if (process.platform === 'win32') {
    const candidates = [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    ]
    return candidates.find((p) => existsSync(p)) ?? candidates[0]
  }
  if (process.platform === 'darwin') {
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  }
  return 'google-chrome'
}

const runBrowser = (url: string) =>
  promisify(execFile)(
    resolveBrowserPath(),
    ['--headless', '--no-first-run', '--disable-background-networking', '--dump-dom', url],
    { timeout: 45_000, windowsHide: true },
  )

test('実画面での料金変更、応答が途切れた後の再送、トークン表示、管理台帳ログインと取消', async (t) => {
  // Inject a cloned config object instead of mutating imported clinic.json.
  let liveConfig = {
    ...structuredClone(baseConfig),
    requiredCustomerFields: ['customerName', 'customerContact'],
  }
  const demo = await createDemo({
    adminToken: 'browser-test-admin-token-1234',
    getConfig: () => liveConfig,
  })
  t.after(() => demo.close())

  const flow = browserScript(readFileSync(new URL('browser-flow.ts', import.meta.url), 'utf8'))
  let finish: () => void = () => {}
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  t.after(() => finish())

  const statuses: number[] = []
  // 予約は保存されたのに、応答だけが届かない状況を再現する回数。
  let responsesToLose = 2
  let rateLimitNext = false
  const server = await listen(async (req) => {
    const path = new URL(req.url).pathname
    if (path === '/') {
      const page = await demo.fetch(req)
      const entry =
        '<script type="module" src="/test/flow.js"></script><img hidden src="/test/wait">'
      return new Response((await page.text()).replace('</body>', `${entry}</body>`), page)
    }
    if (path === '/test/flow.js') {
      return new Response(flow, { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    if (path === '/test/done') finish()
    if (path === '/test/wait' || (path === '/api/availability' && statuses.includes(201))) {
      await done
    }
    if (path.startsWith('/test/')) return new Response(null, { status: 204 })
    if (path === '/api/bookings' && req.method === 'POST' && statuses.length === 0) {
      const next = structuredClone(liveConfig)
      next.services[0].price = next.services[0].price === 100 ? 101 : 100
      liveConfig = next
    }
    if (path === '/api/bookings' && rateLimitNext) {
      rateLimitNext = false
      statuses.push(429)
      return Response.json(
        { error: '操作が集中しています。', code: 'RATE_LIMITED' },
        { status: 429 },
      )
    }
    const response = await demo.fetch(req)
    if (req.method === 'POST') statuses.push(response.status)
    if (path === '/api/bookings' && response.ok && responsesToLose > 0) {
      responsesToLose--
      rateLimitNext = responsesToLose === 0
      throw new Error('response lost')
    }
    return response
  })
  t.after(() => server.close())

  const { stdout } = await runBrowser(server.origin)
  assert.deepEqual(statuses, [409, 201, 200, 429, 200, 200, 200])
  assert.equal(stdout.match(/<title>(.*?)<\/title>/)?.[1], 'PASS')
})

test('管理台帳: お名前、開始時刻を過ぎた予約、お客さんからの見え方', async (t) => {
  // 14:00 で時刻を止め、開始前と開始後の予約が同じ日に並ぶ状態を作る。
  const fixedNow = '2027-02-01T14:00:00+09:00'
  let clock = '2027-02-01T08:00:00+09:00'
  const demo = await createDemo({
    adminToken: 'browser-test-admin-token-1234',
    config: { ...structuredClone(baseConfig), closedDates: [] },
    now: () => new Date(clock),
  })
  t.after(() => demo.close())

  const flow = browserScript(readFileSync(new URL('browser-ledger.ts', import.meta.url), 'utf8'))
  let report: (result: unknown) => void = () => {}
  const result = new Promise<unknown>((resolve) => {
    report = resolve
  })
  t.after(() => report(null))

  const server = await listen(async (req) => {
    const path = new URL(req.url).pathname
    if (path === '/') {
      const page = await demo.fetch(req)
      const html = (await page.text())
        .replace('<head>', '<head><script src="/test/clock.js"></script>')
        .replace(
          '</body>',
          '<script type="module" src="/test/ledger.js"></script><img hidden src="/test/wait"></body>',
        )
      return new Response(html, page)
    }
    const scripts: Record<string, string> = {
      '/test/clock.js': `const RealDate = Date
        globalThis.Date = class extends RealDate {
          constructor(...args) { super(...(args.length ? args : [${Date.parse(fixedNow)}])) }
          static now() { return ${Date.parse(fixedNow)} }
        }`,
      '/test/ledger.js': flow,
    }
    if (scripts[path]) {
      return new Response(scripts[path], {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
      })
    }
    if (path === '/test/result') report(await req.json())
    if (path === '/test/wait') await result
    if (path.startsWith('/test/')) return new Response(null, { status: 204 })
    return demo.fetch(req)
  })
  t.after(() => server.close())

  const clinic = (await (await fetch(`${server.origin}/api/clinic`)).json()) as ClinicInfo
  for (const [time, customerName] of [
    ['09:00', '予約 太郎'],
    ['16:00', '予約 花子'],
  ]) {
    const created = await fetch(`${server.origin}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date: '2027-02-01',
        time,
        serviceId: clinic.services[0].id,
        quote: clinic.services[0].quote,
        customerName,
        customerContact: 'ledger@example.com',
      }),
    })
    assert.equal(created.status, 201)
  }
  clock = fixedNow

  await runBrowser(server.origin)
  const seen = (await result) as Record<string, unknown>
  assert.equal(seen.enterLogsIn, true)
  assert.match(String(seen.cancelDialog), /お名前　予約 花子/)
  assert.deepEqual(
    [seen.tabForCustomers, seen.tabForStaff, seen.tabAfterLogout],
    [false, true, false],
  )
  assert.deepEqual(seen.buttons, { upcoming: ['キャンセル'], started: ['個人情報を削除'] })
  assert.match(String(seen.eraseDialog), /お名前　予約 太郎[\s\S]*元に戻せません/)
  assert.equal(seen.customer, '予約 花子')
  assert.match(String(seen.meta), /^予約番号 #\w+ {2}\/ {2}ledger@example\.com$/)
})

for (const allowed of [true, false]) {
  const title = allowed
    ? '許可したサイトからは予約 API を使えるが、管理台帳は読めない'
    : '許可していないサイトからは何も読めず、予約もできない'
  test(`別サイトのブラウザ: ${title}`, async (t) => {
    const script = browserScript(
      readFileSync(new URL('browser-partner.ts', import.meta.url), 'utf8'),
    )
    let report: (result: unknown) => void = () => {}
    const result = new Promise<unknown>((resolve) => {
      report = resolve
    })
    t.after(() => report(null))

    let apiOrigin = ''
    const partner = await listen(async (req) => {
      const path = new URL(req.url).pathname
      if (path === '/') {
        const page = `<script type="module" src="/partner.js?api=${apiOrigin}"></script><img hidden src="/test/wait">`
        return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
      if (path === '/partner.js') {
        return new Response(script, {
          headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
        })
      }
      if (path === '/test/result') report(await req.json())
      if (path === '/test/wait') await result
      return new Response(null, { status: 204 })
    })
    t.after(() => partner.close())

    const demo = await createDemo({
      adminToken: 'browser-test-admin-token-1234',
      allowedOrigins: allowed ? partner.origin : 'https://other.example',
    })
    t.after(() => demo.close())
    const reached: string[] = []
    const server = await listen((req) => {
      if (req.method === 'POST') reached.push(new URL(req.url).pathname)
      return demo.fetch(req)
    })
    t.after(() => server.close())
    apiOrigin = server.origin

    await runBrowser(partner.origin)
    assert.deepEqual(
      await result,
      allowed
        ? {
            clinic: 200,
            slots: 200,
            created: 201,
            replayed: [200, 'true'],
            invalid: [400, 'VALIDATION_ERROR'],
            cancelled: 200,
            mcp: 200,
            admin: 0,
          }
        : {
            clinic: 0,
            slots: 0,
            created: 0,
            replayed: [0, null],
            invalid: [0, null],
            cancelled: 0,
            mcp: 0,
            admin: 0,
          },
    )
    if (!allowed) assert.deepEqual(reached, [])
  })
}
