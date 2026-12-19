import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHmac, randomBytes } from 'node:crypto'
import { handle } from '../src/worker.ts'
import { scheduleFor, type Booking } from '../src/booking.ts'
import { credentialMessage } from '../src/access.ts'
import config from '../clinic.json' with {type:'json'}

const origin = 'https://workshop.example'
const workshop = {key:randomBytes(32).toString('hex'),seats:10,disabled:[],expiresAt:'2027-02-02T00:00:00.000Z'}
const allow = {limit:async () => ({success:true})}
const deny = {limit:async () => ({success:false})}
const env = {
  WORKSHOP_ACCESS:JSON.stringify(workshop), SUPABASE_URL:'https://abcdefghijklmnopqrst.supabase.co',
  SUPABASE_SECRET_KEY:'sb_secret_fake_for_tests',
  AUTH_LIMIT:allow, READ_LIMIT:allow, WRITE_LIMIT:allow,
  ASSETS:{fetch:async () => new Response('training page')},
}
const now = () => new Date('2027-02-01T00:00:00+09:00')
function req(path:string,data?:object,name='seat001') {
  const pass = createHmac('sha256',workshop.key).update(credentialMessage(name,workshop.expiresAt)).digest('base64url')
  const Authorization = 'Basic '+btoa(name+':'+pass)
  return new Request(origin + path, data ? {
    method:'POST', body:JSON.stringify(data),
    headers:{Authorization,Origin:origin,'Content-Type':'application/json','X-Clinic-Demo':'1'},
  } : {headers:{Authorization}})
}
const offline = () => { throw new Error('このテストではDBを呼び出しません') }

function exampleBooking() {
  const schedule = scheduleFor(config,now)
  const {days, services} = schedule.info()
  const day = days.find(d => d.open)
  assert.ok(day)
  const service = services[0]
  const slot = schedule.slots(day.date,service.id,[]).find(t => t.available)
  assert.ok(slot)
  const body = {date:day.date,time:slot.time,serviceId:service.id,quote:service.quote}
  return {schedule,day,service,slot,body}
}

test('講座の個別認証を確認し、旧共通ログイン、期限切れ、設定不足を拒否する', async () => {
  for (const path of ['/', '/api/clinic','/api/bookings?date=2027-02-01','/api/cancel']) {
    assert.equal((await handle(new Request(origin+path),env,offline,now)).status,401)
    const old = req(path)
    old.headers.set('Authorization','Basic '+btoa('demo:old-workshop-password'))
    assert.equal((await handle(old,env,offline,now)).status,401)
    assert.equal((await handle(req(path),{...env,WORKSHOP_ACCESS:''},offline,now)).status,503)
    assert.equal((await handle(req(path),env,offline,() => new Date(workshop.expiresAt))).status,403)
    assert.equal((await handle(req(path,undefined,'seat011'),env,offline,now)).status,401)
  }
  const page = await handle(req('/'),env,offline,now)
  assert.equal(await page.text(),'training page')
  assert.match(page.headers.get('Cache-Control') ?? '',/no-store/)
  const data = await (await handle(req('/api/clinic'),env,offline,now)).text()
  const info: unknown = JSON.parse(data)
  assert.deepEqual(info,{...scheduleFor(config,now).info(),seat:'seat001',expiresAt:workshop.expiresAt})
  assert.ok(!data.includes(env.SUPABASE_SECRET_KEY) && !data.includes(workshop.key))
})

test('読み書きと認証失敗の頻度制限で429を返し、DBに進まない', async () => {
  const blocked = {...env,AUTH_LIMIT:deny,READ_LIMIT:deny,WRITE_LIMIT:deny}
  for (const r of [req('/api/clinic'),req('/api/cancel',{id:'demo'}),req('/',undefined,'seat999')]) {
    const res = await handle(r,blocked,offline,now)
    assert.equal(res.status,429)
    assert.equal(res.headers.get('Retry-After'),'60')
  }
})

test('別オリジン、不正な日時、外部指定の台帳や料金、過大な入力を拒否する', async () => {
  const {body} = exampleBooking()
  for (const r of [
    req('/api/bookings?date=2027-02-31'),
    req('/api/bookings?date=2027-02-01&workspace=external'),
    req('/api/bookings',{...body,price:1}),
    req('/api/cancel',{id:'id',p_workspace:'other'}),
  ]) assert.equal((await handle(r,env,offline,now)).status,400)
  const cross = req('/api/cancel',{id:'id'})
  cross.headers.set('Origin','https://other.example')
  assert.equal((await handle(cross,env,offline,now)).status,403)
  assert.equal((await handle(req('/api/cancel',{id:'a'.repeat(2100)}),env,offline,now)).status,413)
})

test('確認後に料金が変わった予約は、DBへ書き込む前に再確認を求める', async () => {
  const {body,service} = exampleBooking()
  const previous = scheduleFor({
    ...config, services: [{...config.services[0], price: service.price === 0 ? 1 : 0}],
  },now).info().services[0]
  let writes = 0
  const unexpected = () => { writes++; return offline() }
  const stale = await handle(req('/api/bookings',{...body,quote:previous.quote}),env,unexpected,now)
  assert.equal(stale.status,409)
  const {quote, ...missing} = body
  assert.equal((await handle(req('/api/bookings',missing),env,unexpected,now)).status,400)
  assert.equal((await handle(req('/api/bookings',{...body,quote:42}),env,unexpected,now)).status,400)
  assert.equal(writes,0)
})

test('席別のRPC引数、予約・取消・重複時の応答、内部IDとエラーの非公開を確認する', async () => {
  const {schedule,day,service,slot,body} = exampleBooking()
  const id='00000000-0000-4000-8000-000000000010'
  const row = {id,code:'123456789A',date:day.date,start_time:slot.time+':00',end_time:slot.end+':00',
    service_id:service.id,service_name:service.name,status:'booked',price:service.price}
  let mode: 'normal' | 'conflict' | 'empty' | 'wrong' | 'invalidPrice' = 'normal'
  const calls:{op:string,payload:Record<string,unknown>}[]=[]
  function isRecord(value:unknown): value is Record<string,unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  }
  const send = async (url:string,init:RequestInit) => {
    const headers=new Headers(init.headers)
    assert.equal(headers.get('apikey'),env.SUPABASE_SECRET_KEY)
    assert.equal(headers.get('Authorization'),null)
    assert.equal(init.method,'POST')
    assert.equal(init.redirect,'error')
    assert.ok(url.startsWith(env.SUPABASE_URL+'/rest/v1/rpc/'))
    const op = url.split('/').pop()
    assert.ok(op && typeof init.body === 'string')
    const payload:unknown = JSON.parse(init.body)
    assert.ok(isRecord(payload) && typeof payload.p_workspace === 'string')
    calls.push({op,payload})
    if (mode==='conflict') return Response.json({code:'23P01',message:'private DB details'},{status:400})
    if (mode==='empty') return Response.json([])
    return Response.json([{...row,workspace_id:mode==='wrong'?'other':payload.p_workspace,
      price:mode==='invalidPrice' ? '0' : row.price,
      status:op==='clinic_cancel'?'cancelled':'booked'}])
  }
  const run=(request:Request) => handle(request,env,send,now)
  const res=await run(req('/api/bookings',body))
  assert.equal(res.status,201)
  const expected:Booking = {id,code:row.code,date:day.date,time:slot.time,end:slot.end,
    serviceId:service.id,serviceName:service.name,price:service.price,status:'booked'}
  assert.deepEqual(await res.json(),expected)
  const workspace=calls[0].payload.p_workspace
  assert.ok(typeof workspace === 'string')
  assert.match(workspace,/^[0-9a-f-]{36}$/)
  assert.deepEqual(calls[0],{op:'clinic_book',payload:{p_workspace:workspace,p_date:day.date,
    p_start_time:slot.time,p_end_time:slot.end,p_service_id:service.id,p_service_name:service.name,p_price:service.price}})
  mode='conflict'
  const conflict=await run(req('/api/bookings',body))
  assert.equal(conflict.status,409)
  assert.ok(!(await conflict.text()).includes('private'))
  mode='normal'
  const times=await run(req('/api/slots?date='+day.date+'&serviceId='+service.id))
  assert.deepEqual(await times.json(),schedule.slots(day.date,service.id,[expected]))
  assert.deepEqual(calls[2],{op:'clinic_list',payload:{p_workspace:workspace,p_date:day.date,p_active_only:true}})
  const ledger='/api/bookings?date='+day.date
  await run(req(ledger,undefined,'seat002'))
  assert.notEqual(calls[3].payload.p_workspace,workspace)
  assert.equal(calls[3].payload.p_active_only,false)
  const cancel=await run(req('/api/cancel',{id}))
  assert.equal(cancel.status,200)
  assert.deepEqual(await cancel.json(),{...expected,status:'cancelled'})
  assert.deepEqual(calls[4],{op:'clinic_cancel',payload:{p_workspace:workspace,p_id:id}})
  mode='empty'
  assert.equal((await run(req('/api/cancel',{id},'seat002'))).status,409)
  assert.equal(calls[3].payload.p_workspace,calls[5].payload.p_workspace)
  mode='wrong'
  assert.equal((await run(req(ledger))).status,502)
  mode='invalidPrice'
  assert.equal((await run(req(ledger))).status,502)
})
