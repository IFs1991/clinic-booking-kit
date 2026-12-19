import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { promisify } from 'node:util'
import config from '../clinic.json' with {type:'json'}
import { browserScript, createDemo, listen } from '../scripts/demo.ts'

const chrome = process.env.CHROME_PATH || ({
  win32: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  linux: 'google-chrome',
} as const)[process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux']

test('実画面での料金変更、再確認、空き枠更新中の台帳表示と取消', async t => {
  const demo = await createDemo()
  t.after(() => demo.close())
  const flow = browserScript(readFileSync(new URL('browser-flow.ts', import.meta.url), 'utf8'))
  let finish: () => void = () => {}
  const done = new Promise<void>(resolve => { finish = resolve })
  const statuses: number[] = []
  const [service] = config.services
  assert.ok(service)
  const originalPrice = service.price
  t.after(() => { service.price = originalPrice; finish() })
  const server = await listen(async req => {
    const path = new URL(req.url).pathname
    if (path === '/') {
      const page = await demo.fetch(req)
      // Chrome は load の完了後にDOMを出力する。テスト終了まで画像の応答を待たせる。
      const entry = '<script type="module" src="/test/flow.js"></script><img hidden src="/test/wait">'
      return new Response((await page.text()).replace('</body>', entry + '</body>'), page)
    }
    if (path === '/test/flow.js') return new Response(flow, {headers:{'Content-Type':'text/javascript'}})
    if (path === '/test/done') finish()
    if (path === '/test/wait' || (path === '/api/slots' && statuses.includes(201))) {
      await done
    }
    if (path.startsWith('/test/')) return new Response(null, {status:204})
    if (path === '/api/bookings' && req.method === 'POST' && !statuses.length) {
      service.price = originalPrice === 100 ? 101 : 100
    }
    const response = await demo.fetch(req)
    if (req.method === 'POST') statuses.push(response.status)
    return response
  })
  t.after(() => server.close())
  const {stdout} = await promisify(execFile)(chrome, [
    '--headless', '--no-first-run', '--disable-background-networking', '--dump-dom', server.origin,
  ], {timeout:45000, windowsHide:true})
  assert.deepEqual(statuses, [409, 201, 200])
  assert.equal(stdout.match(/<title>(.*?)<\/title>/)?.[1], 'PASS')
})
