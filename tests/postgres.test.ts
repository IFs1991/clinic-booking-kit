import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { handle } from '../src/worker.ts'
import { scheduleFor } from '../src/booking.ts'
import config from '../clinic.json' with {type:'json'}

async function database(t: TestContext) {
  const pg = new PGlite()
  t.after(() => pg.close())
  await pg.exec('create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;')
  const dir = new URL('../supabase/migrations/', import.meta.url)
  for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    await pg.exec(readFileSync(new URL(file, dir), 'utf8'))
  }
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
  const folder = join(dir,readdirSync(dir)[0])
  const read = (name:string) => readFileSync(join(folder,name+'.txt'),'utf8')
  execFileSync(process.execPath,[script('worker-secrets')],{env:{...env,
    RUNNER_TEMP:root, SUPABASE_PROJECT_REF:'abcdefghijklmnopqrst',
    SUPABASE_SECRET_KEY:'sb_secret_fixture_not_a_real_key_123',WORKSHOP_ACCESS:read('worker'),
  }})
  const allow = {limit:async () => ({success:true})}
  const bindings = {
    ...JSON.parse(readFileSync(join(root,'workshop-secrets.json'),'utf8')),
    AUTH_LIMIT:allow, READ_LIMIT:allow, WRITE_LIMIT:allow,
  }
  // 外部通信は行わず、PostgRESTの代わりに同名のDB関数をローカルで実行する。
  const rpc = async (url:string,init:RequestInit) => {
    const p = JSON.parse(String(init.body))
    const ops:Record<string,[string,unknown[]]> = {
      clinic_book:['select row_to_json(r) as item from public.clinic_book($1,$2,$3,$4,$5,$6,$7) r',
        [p.p_workspace,p.p_date,p.p_start_time,p.p_end_time,p.p_service_id,p.p_service_name,p.p_price]],
      clinic_list:['select row_to_json(r) as item from public.clinic_list($1,$2,$3) r',
        [p.p_workspace,p.p_date,p.p_active_only]],
      clinic_cancel:['select row_to_json(r) as item from public.clinic_cancel($1,$2) r',
        [p.p_workspace,p.p_id]],
    }
    const [sql,params] = ops[url.split('/').pop()!]
    const result = await pg.query(sql,params)
    return Response.json(result.rows.map(row => row.item))
  }
  const instant = new Date()
  const now = () => instant
  const origin = 'https://workshop.example'
  async function run(name:string,path:string,status:number,data?:object) {
    const pass = read(name).match(/パスワード\s+(\S+)/)?.[1]
    const request = new Request(origin+path,{
      headers:{Authorization:'Basic '+btoa(name+':'+pass), Origin:origin,
        'X-Clinic-Demo':'1','Content-Type':'application/json'},
      method:data?'POST':'GET',body:JSON.stringify(data),
    })
    const response = await handle(request,bindings,rpc,now)
    assert.equal(response.status,status)
    return response.json()
  }
  const schedule = scheduleFor(config,now)
  const day = schedule.info().days.slice(1).find(d=>d.open)!
  const service = config.services[0]
  const slot = schedule.slots(day.date,service.id,[]).find(t=>t.available)!
  const body = {date:day.date,time:slot.time,serviceId:service.id}
  const ledger = '/api/bookings?date='+day.date
  const first = await run('seat001','/api/bookings',201,body)
  assert.deepEqual(await run('seat002',ledger,200),[])
  await run('seat002','/api/cancel',409,{id:first.id})
  assert.deepEqual(await run('seat001',ledger,200),[first])
  const second = await run('seat002','/api/bookings',201,body)
  await run('seat001','/api/cancel',200,{id:first.id})
  assert.deepEqual(await run('seat002',ledger,200),[second])
  await run('seat001','/api/bookings',201,body)
})
