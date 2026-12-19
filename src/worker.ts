import type { Env } from '../cloudflare.config.ts'
import config from '../clinic.json' with { type: 'json' }
import { BookingError, scheduleFor, validateDate } from './booking.ts'
import { identify, readWorkshop } from './access.ts'
import { supabase, type Send } from './supabase.ts'

type WorkerBindings = Omit<Env, 'ASSETS'> & {
  ASSETS: { fetch(request: Request): Promise<Response> }
}

const headers = {
  'Cache-Control': 'private, no-store',
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
}
const json = (status: number, data: unknown) => Response.json(data, {status, headers})

const throttled = () => Response.json({error:'操作が集中しています。1分後に再度お試しください。'},
  {status:429,headers:{...headers,'Retry-After':'60'}})

function matchesFields<K extends string>(data: unknown, fields: K[]): data is Record<K, string> {
  return typeof data === 'object' && data !== null && !Array.isArray(data) &&
    Object.keys(data).length === fields.length && fields.every(k => Object.hasOwn(data, k)) &&
    Object.values(data).every((v: unknown) => typeof v === 'string')
}

async function input<K extends string>(req: Request, fields: K[]): Promise<Record<K, string>> {
  if (req.headers.get('Content-Type')?.split(';')[0] !== 'application/json' ||
      req.headers.get('X-Clinic-Demo') !== '1' ||
      req.headers.get('Origin') !== new URL(req.url).origin) {
    throw new BookingError(403, '予約体験版の画面から操作してください。')
  }
  const invalid = new BookingError(400, '入力内容を確認してください。')
  const reader = req.body?.getReader()
  if (!reader) throw invalid
  let size = 0
  const bytes = new Uint8Array(2048)
  while (true) {
    const {done,value} = await reader.read()
    if (done) break
    if (size + value.length > bytes.length) {
      await reader.cancel()
      throw new BookingError(413, '入力が長すぎます。')
    }
    bytes.set(value, size)
    size += value.length
  }
  let data: unknown
  try { data = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0,size))) }
  catch { throw invalid }
  if (!matchesFields(data, fields)) throw invalid
  return data
}

export async function handle(req: Request, env: WorkerBindings, send: Send = fetch, now = () => new Date()) {
  try {
    const url = new URL(req.url)
    const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname)
    if (url.protocol !== 'https:' && !local) return json(403, {error:'HTTPSで開いてください。'})
    const workshop = readWorkshop(env.WORKSHOP_ACCESS)
    if (!workshop) return json(503, {error:'講座用の設定が必要です。'})
    if (now().getTime() >= Date.parse(workshop.expiresAt)) {
      return json(403, {error:'講座の有効期限が切れました。'})
    }
    const auth = req.headers.get('Authorization')
    const seat = await identify(auth, workshop)
    if (!seat) {
      // 初回の認証ダイアログ表示は失敗に含めず、同じ会場の受講者に配慮する。
      if (auth) {
        const ip = req.headers.get('CF-Connecting-IP') || 'local'
        if (!(await env.AUTH_LIMIT.limit({key:'clinic-auth:' + ip})).success) return throttled()
      }
      return Response.json({error:'個別に配布されたユーザー名とパスワードを入力してください。'}, {
        status:401, headers: {...headers,'WWW-Authenticate':'Basic realm="Clinic Workshop"'},
      })
    }
    const path = url.pathname
    if (!path.startsWith('/api/')) {
      if (!['GET','HEAD'].includes(req.method)) return json(405, {error:'この操作はできません。'})
      const asset = await env.ASSETS.fetch(new Request(req.url, {method:req.method}))
      const response = new Response(asset.body, asset)
      for (const [k,v] of Object.entries(headers)) response.headers.set(k,v)
      return response
    }
    const limit = req.method === 'GET' ? env.READ_LIMIT : env.WRITE_LIMIT
    if (!(await limit.limit({key:seat.workspace})).success) return throttled()
    const schedule = scheduleFor(config, now)
    if (req.method === 'GET' && path === '/api/clinic') return json(200, {...schedule.info(),seat:seat.name,expiresAt:workshop.expiresAt})
    const db = supabase(env, seat.workspace, send)
    if (req.method === 'GET' && ['/api/bookings','/api/slots'].includes(path)) {
      const allowed = path === '/api/bookings' ? ['date'] : ['date','serviceId']
      if (Array.from(url.searchParams.keys()).some(k => !allowed.includes(k)) ||
          allowed.some(k => url.searchParams.getAll(k).length !== 1)) {
        throw new BookingError(400, '日付またはメニューの指定を確認してください。')
      }
      const day = url.searchParams.get('date') ?? ''
      validateDate(day)
      if (path === '/api/bookings') return json(200, await db.list(day))
      const service = url.searchParams.get('serviceId') ?? ''
      return json(200, schedule.slots(day, service, await db.list(day, true)))
    }
    if (req.method === 'POST' && path === '/api/bookings') {
      const {date, time, serviceId, quote} = await input(req, ['date','time','serviceId','quote'])
      return json(201, await db.create(schedule.prepare(date, time, serviceId, quote)))
    }
    if (req.method === 'POST' && path === '/api/cancel') {
      const data = await input(req, ['id'])
      return json(200, await db.cancel(data.id))
    }
    return json(404, {error:'該当する操作がありません。'})
  } catch (error) {
    if (error instanceof BookingError) return json(error.status, {error:error.message})
    return json(500, {error:'処理を完了できませんでした。台帳を確認してください。'})
  }
}

export default {
  fetch(request: Request, env: Env) { return handle(request, env) },
} satisfies ExportedHandler<Env>
