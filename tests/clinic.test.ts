import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { URL } from 'node:url'
import { scheduleFor, type Slot } from '../src/booking.ts'
import config from '../clinic.json' with {type:'json'}

const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8')

test('配布する clinic.json の全メニューに有効な予約枠がある', () => {
  const schedule = scheduleFor(config, () => new Date('2027-02-01T00:00:00+09:00'))
  const { days, services } = schedule.info()
  const published = config.services.map(({id,name,minutes,price}) => ({id,name,minutes,price}))
  assert.deepEqual(services.map(({quote, ...service}) => service), published)
  assert.ok(services.length, 'clinic.json の services にメニューを登録してください。')
  const day = days.find(d => d.open)
  assert.ok(day, '診療日がありません。clinic.json の closedWeekdays を確認してください。')
  for (const service of services) {
    const slot: Slot | undefined = schedule.slots(day.date, service.id, []).find(s => s.available)
    assert.ok(slot, service.name + ' の予約枠がありません。施術時間と営業時間を確認してください。')
    assert.ok(typeof service.quote === 'string' && service.quote.length > 0)
    const booking = schedule.prepare(day.date, slot.time, service.id, service.quote)
    assert.equal(booking.serviceName, service.name)
    assert.equal(booking.end, slot.end)
    assert.equal(booking.price, service.price)
  }
})

test('画面の要素IDが重複せず、参照先の要素とファイルが存在する', () => {
  const html = read('index.html')
  const ids = Array.from(html.matchAll(/\sid=["']([^"']+)["']/g), m => m[1])
  const unique = new Set(ids)
  assert.equal(ids.length, unique.size, 'index.html に同じIDが複数あります。')
  const source = read('web/app.ts')
  assert.match(html, /src=["']\/web\/app\.ts["']/)
  for (const [, id] of source.matchAll(/\$\(["']([^"']+)["']\)/g)) {
    assert.ok(unique.has(id), 'index.html に id="' + id + '" がありません。')
  }
  const assets = [
    ...html.matchAll(/(?:src|href)=["']\/([^"']+)["']/g),
    ...read('public/style.css').matchAll(/url\(["']?\/([^"')]+)["']?\)/g),
  ]
  for (const [, path] of assets) {
    if (path === 'web/app.ts') continue
    assert.ok(read('public/' + path).length, 'public/' + path + ' が空です。')
  }
})
