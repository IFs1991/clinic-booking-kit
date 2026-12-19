import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { createDatabase, localRpc } from '../scripts/local-db.ts'
import { handle } from '../src/worker.ts'
import { scheduleFor } from '../src/booking.ts'
import config from '../clinic.json' with {type:'json'}

async function database(t: TestContext) {
  const pg = await createDatabase()
  t.after(() => pg.close())
  return pg
}

test('PostgreSQLでRLS・権限、時間の重複、隣接、取消と再予約を検証する', async t => {
  const pg = await database(t)
  await pg.exec(readFileSync(new URL('./sql/booking.sql', import.meta.url), 'utf8'))
})

test('発行した2人分のログイン情報でWorkerからDBまで予約・台帳・取消を検証する', async t => {
  const pg = await database(t)
  await pg.exec('set role service_role')
  const root = mkdtempSync(join(tmpdir(),'kit-integration-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const script = (name:string) => fileURLToPath(new URL('../scripts/'+name+'.ts',import.meta.url))
  const env = {...process.env,HOME:root,USERPROFILE:root}
  execFileSync(process.execPath,[script('seats'),'2','24'],{env})
  const dir = join(root,'clinic-booking-access')
  const [session] = readdirSync(dir)
  assert.ok(session)
  const folder = join(dir,session)
  const read = (name:string) => readFileSync(join(folder,name+'.txt'),'utf8')
  execFileSync(process.execPath,[script('worker-secrets')],{env:{...env,
    RUNNER_TEMP:root, SUPABASE_PROJECT_REF:'abcdefghijklmnopqrst',
    SUPABASE_SECRET_KEY:'sb_secret_fixture_not_a_real_key_123',WORKSHOP_ACCESS:read('worker'),
  }})
  const secrets:unknown = JSON.parse(readFileSync(join(root,'workshop-secrets.json'),'utf8'))
  assert.ok(secrets && typeof secrets === 'object')
  assert.ok('SUPABASE_URL' in secrets && typeof secrets.SUPABASE_URL === 'string')
  assert.ok('SUPABASE_SECRET_KEY' in secrets && typeof secrets.SUPABASE_SECRET_KEY === 'string')
  assert.ok('WORKSHOP_ACCESS' in secrets && typeof secrets.WORKSHOP_ACCESS === 'string')
  const allow = {limit:async () => ({success:true})}
  const bindings = {
    SUPABASE_URL:secrets.SUPABASE_URL, SUPABASE_SECRET_KEY:secrets.SUPABASE_SECRET_KEY,
    WORKSHOP_ACCESS:secrets.WORKSHOP_ACCESS, ASSETS:{fetch:async () => new Response('training page')},
    AUTH_LIMIT:allow, READ_LIMIT:allow, WRITE_LIMIT:allow,
  }
  // 外部通信は行わず、PostgRESTの代わりに同名のDB関数をローカルで実行する。
  const rpc = localRpc(pg)
  const instant = new Date()
  const now = () => instant
  const origin = 'https://workshop.example'
  const schedule = scheduleFor(config,now)
  const {days,services} = schedule.info()
  const day = days.slice(1).find(d=>d.open)
  assert.ok(day)
  const service = services[0]
  const slot = schedule.slots(day.date,service.id,[]).find(t=>t.available)
  assert.ok(slot)
  const body = {date:day.date,time:slot.time,serviceId:service.id,quote:service.quote}
  const ledger = '/api/bookings?date='+day.date
  async function run(name:string,path:string,status:number,data?:typeof body | {id:string}):Promise<unknown> {
    const pass = read(name).match(/パスワード\s+(\S+)/)?.[1]
    assert.ok(pass)
    const request = new Request(origin+path,{
      headers:{Authorization:'Basic '+btoa(name+':'+pass), Origin:origin,
        'X-Clinic-Demo':'1','Content-Type':'application/json'},
      method:data?'POST':'GET',body:JSON.stringify(data),
    })
    const response = await handle(request,bindings,rpc,now)
    assert.equal(response.status,status)
    return response.json()
  }
  const first = await run('seat001','/api/bookings',201,body)
  assert.ok(first && typeof first === 'object' && 'id' in first && typeof first.id === 'string')
  assert.ok('code' in first && typeof first.code === 'string')
  assert.deepEqual(first,{
    id:first.id,code:first.code,date:day.date,time:slot.time,end:slot.end,
    serviceId:service.id,serviceName:service.name,price:service.price,status:'booked',
  })
  await run('seat001','/api/bookings',409,body)
  assert.deepEqual(await run('seat002',ledger,200),[])
  await run('seat002','/api/cancel',409,{id:first.id})
  assert.deepEqual(await run('seat001',ledger,200),[first])
  const second = await run('seat002','/api/bookings',201,body)
  await run('seat001','/api/cancel',200,{id:first.id})
  assert.deepEqual(await run('seat002',ledger,200),[second])
  await run('seat001','/api/bookings',201,body)
})
