import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { URL } from 'node:url'
import config from '../clinic.json' with { type: 'json' }
import cloudflareConfig from '../cloudflare.config.ts'
import { type Slot, scheduleFor } from '../src/booking.ts'

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('配布する clinic.json と clinic.schema.json が有効で全メニューに予約枠がある', () => {
  const schema: unknown = JSON.parse(read('clinic.schema.json'))
  assert.ok(schema && typeof schema === 'object' && '$schema' in schema)
  const schedule = scheduleFor(config, () => new Date('2027-02-01T00:00:00+09:00'))
  const { days, services } = schedule.info()
  const published = config.services.map(({ id, name, minutes, bufferMinutes, price }) => ({
    id,
    name,
    minutes,
    bufferMinutes: bufferMinutes ?? 0,
    price,
  }))
  assert.deepEqual(
    services.map(({ quote: _quote, ...service }) => service),
    published,
  )
  assert.ok(services.length, 'clinic.json の services にメニューを登録してください。')
  const day = days.find((d) => d.open)
  assert.ok(day, '診療日がありません。clinic.json の closedWeekdays を確認してください。')
  for (const service of services) {
    const slot: Slot | undefined = schedule.slots(day.date, service.id, []).find((s) => s.available)
    assert.ok(slot, `${service.name} の予約枠がありません。施術時間と営業時間を確認してください。`)
    assert.ok(typeof service.quote === 'string' && service.quote.length > 0)
    const booking = schedule.prepare(day.date, slot.time, service.id, service.quote)
    assert.equal(booking.serviceName, service.name)
    assert.equal(booking.end, slot.end)
    assert.equal(booking.price, service.price)
  }
})

test('画面の要素IDが重複せず、参照先の要素とファイルが存在する', () => {
  const html = read('index.html')
  const ids = Array.from(html.matchAll(/\sid=["']([^"']+)["']/g), (m) => m[1])
  const unique = new Set(ids)
  assert.equal(ids.length, unique.size, 'index.html に同じIDが複数あります。')
  const source = read('web/app.ts')
  assert.match(html, /src=["']\/web\/app\.ts["']/)
  for (const [, id] of source.matchAll(/\$\(["']([^"']+)["']\)/g)) {
    assert.ok(unique.has(id), `index.html に id="${id}" がありません。`)
  }
  const assets = [
    ...html.matchAll(/(?:src|href)=["']\/([^"']+)["']/g),
    ...read('public/style.css').matchAll(/url\(["']?\/([^"')]+)["']?\)/g),
  ]
  for (const [, path] of assets) {
    if (path === 'web/app.ts' || path.startsWith('api/') || path === 'llms.txt') continue
    assert.ok(read(`public/${path}`).length, `public/${path} が空です。`)
  }
})

test('.dev.vars.example で案内する項目は、.dev.vars から Worker に渡る項目だけにする', () => {
  // 開発サーバーが .dev.vars から渡すのは secret だけで、text は cloudflare.config.ts の値が使われる。
  const env: Record<string, { type: string }> = cloudflareConfig.worker.env
  const names = Array.from(
    read('.dev.vars.example').matchAll(/^#?\s*([A-Z_]+)=/gm),
    ([, name]) => name,
  )
  assert.ok(names.includes('SUPABASE_URL'))
  assert.deepEqual(
    names.filter((name) => env[name]?.type !== 'secret'),
    [],
  )
})

test('clinic.schema.json と起動時の検証で、使える設定名が一致する', () => {
  type ObjectSchema = { additionalProperties: boolean; properties: Record<string, object> }
  const schema = JSON.parse(read('clinic.schema.json')) as ObjectSchema & {
    properties: { services: { items: ObjectSchema } }
  }
  const service = schema.properties.services.items
  assert.equal(schema.additionalProperties, false)
  assert.equal(service.additionalProperties, false)

  // エラーに並ぶ「使える設定名」を、スキーマの項目と比べる。
  const accepted = (settings: object) => {
    try {
      scheduleFor(settings)
    } catch (error) {
      const names = /使える設定名: (.*)$/.exec(String(error))?.[1]
      if (names) return names.split(', ').sort()
    }
    throw new Error('設定名のエラーになりません。')
  }
  assert.deepEqual(accepted({ ...config, unknown: 1 }), Object.keys(schema.properties).sort())
  assert.deepEqual(
    accepted({ ...config, services: [{ ...config.services[0], unknown: 1 }] }),
    Object.keys(service.properties).sort(),
  )
})
