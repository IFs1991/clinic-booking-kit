import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDemo, listen } from '../scripts/demo.ts'
import { scheduleFor } from '../src/booking.ts'
import config from '../clinic.json' with {type:'json'}

test('ローカル体験版で予約、重複拒否、キャンセル、再予約ができる', async t => {
  const demo = await createDemo()
  t.after(() => demo.close())
  const server = await listen(demo.fetch)
  t.after(() => server.close())
  const {origin} = server
  const get = (path: string) => fetch(origin + path)
  const post = (path: string, data: object) => fetch(origin + '/api/' + path, {
    method:'POST', headers:{Origin:origin, 'Content-Type':'application/json', 'X-Clinic-Demo':'1'},
    body:JSON.stringify(data),
  })
  assert.match(await (await get('/')).text(), /id="review"/)
  assert.equal((await get('/.dev.vars')).status, 404)
  assert.equal((await get('/scripts/demo.ts')).status, 404)
  const schedule = scheduleFor(config)
  const {days, services} = schedule.info()
  const day = days.slice(1).find(d => d.open)
  const [service] = services
  assert.ok(day && service)
  const [slot] = schedule.slots(day.date, service.id, [])
  assert.ok(slot)
  const body = {date:day.date, time:slot.time, serviceId:service.id, quote:service.quote}
  const ledger = '/api/bookings?date=' + day.date
  assert.equal((await post('bookings', {...body, quote:'outdated'})).status, 409)
  assert.deepEqual(await (await get(ledger)).json(), [])
  const res = await post('bookings', body)
  assert.equal(res.status, 201)
  const first: unknown = await res.json()
  assert.ok(first && typeof first === 'object' && 'id' in first && typeof first.id === 'string')
  assert.equal((await post('bookings', body)).status, 409)
  assert.deepEqual(await (await get(ledger)).json(), [first])
  assert.equal((await post('cancel', {id:first.id})).status, 200)
  assert.equal((await post('bookings', body)).status, 201)
})
