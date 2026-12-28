import defaultConfig from '../clinic.json' with { type: 'json' }
import type { Env } from '../cloudflare.config.ts'
import {
  type AuthContext,
  type AuthEnv,
  assertWriteOrigin,
  authenticate,
  deriveRetryCredentials,
  generateCancelToken,
  hashToken,
  parseAllowedOrigins,
  parseFrameAncestors,
  type RateLimiterBinding,
  requireAdmin,
  resolveAuthMode,
} from './auth.ts'
import { compileClinic, scheduleFor, scheduleFromCompiled, validateDate } from './booking.ts'
import { BookingError } from './errors.ts'
import { logError } from './logger.ts'
import { type BookingServiceActions, handleMcpPayload } from './mcp.ts'
import { dispatchWebhook, type WebhookEnv } from './notify.ts'
import { APP_VERSION, buildLlmsTxt, buildOpenApiSpec } from './openapi.ts'
import type {
  AdminBooking,
  Booking,
  ClinicInfo,
  CreatedBooking,
  HealthInfo,
} from './shared/types.ts'
import { isCancelToken, isIdempotencyKey, isRecord, isUuid } from './shared/validation.ts'
import { type Send, type SupabaseKeys, supabase } from './supabase.ts'

export type WorkerBindings = AuthEnv &
  SupabaseKeys &
  WebhookEnv & {
    ASSETS: { fetch(request: Request): Promise<Response> }
    READ_LIMIT: RateLimiterBinding
    WRITE_LIMIT: RateLimiterBinding
  }

export type HandleOptions = {
  send?: Send
  now?: () => Date
  config?: unknown
  waitUntil?: (promise: Promise<unknown>) => void
}

const MAX_BODY_BYTES = 4096
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const DEFAULT_COMPILED_CLINIC = compileClinic(defaultConfig)

// Admin routes are left out on purpose: the ledger holds PII, so it stays same-origin.
const CORS_PATHS = new Set([
  '/api/health',
  '/api/openapi.json',
  '/api/clinic',
  '/api/availability',
  '/api/slots',
  '/api/bookings',
  '/api/bookings/cancel',
  '/api/mcp',
])

/** CORS headers for browsers on ALLOWED_ORIGINS, or null when the request does not qualify. */
function corsHeaders(
  req: Request,
  env: AuthEnv,
  path: string,
  allowedOrigins: Set<string>,
): Record<string, string> | null {
  const origin = req.headers.get('Origin')
  if (!origin || !allowedOrigins.has(origin)) return null
  if (!CORS_PATHS.has(path) || resolveAuthMode(env) !== 'public') return null
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Expose-Headers': 'Retry-After, Idempotent-Replayed',
    Vary: 'Origin',
  }
}

function securityHeaders(
  isHttps: boolean,
  cacheControl = 'private, no-store',
  frameAncestors: readonly string[] = [],
) {
  const allowFraming = frameAncestors.length > 0
  const frameDirective = allowFraming
    ? `frame-ancestors 'self' ${frameAncestors.join(' ')}`
    : "frame-ancestors 'none'"
  return {
    'Cache-Control': cacheControl,
    ...(isHttps ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
    ...(allowFraming ? {} : { 'X-Frame-Options': 'DENY' }),
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; ${frameDirective}; object-src 'none'; base-uri 'none'; form-action 'none'`,
  }
}

async function readJsonBody(req: Request): Promise<unknown> {
  const mediaType = req.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') {
    throw new BookingError(
      400,
      'Content-Type は application/json を指定してください。',
      'VALIDATION_ERROR',
    )
  }
  const invalid = new BookingError(400, '入力内容を確認してください。', 'VALIDATION_ERROR')
  const reader = req.body?.getReader()
  if (!reader) throw invalid
  let size = 0
  const bytes = new Uint8Array(MAX_BODY_BYTES)
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (size + value.length > bytes.length) {
      await reader.cancel()
      throw new BookingError(413, '入力が長すぎます。', 'PAYLOAD_TOO_LARGE')
    }
    bytes.set(value, size)
    size += value.length
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)))
  } catch {
    throw invalid
  }
}

const CREATE_BOOKING_ALLOWED_KEYS = new Set([
  'date',
  'time',
  'serviceId',
  'quote',
  'customerName',
  'customerContact',
  'notes',
])

function parseCreateBookingFields(raw: unknown) {
  const invalid = () => new BookingError(400, '入力内容を確認してください。', 'VALIDATION_ERROR')
  if (!isRecord(raw)) throw invalid()
  for (const key of Object.keys(raw)) {
    if (!CREATE_BOOKING_ALLOWED_KEYS.has(key)) throw invalid()
  }
  const { date, time, serviceId, quote, customerName, customerContact, notes } = raw
  if (
    typeof date !== 'string' ||
    typeof time !== 'string' ||
    typeof serviceId !== 'string' ||
    typeof quote !== 'string'
  ) {
    throw invalid()
  }
  const cleanOptional = (v: unknown, maxLen: number, allowEmpty = false): string | undefined => {
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'string') throw invalid()
    const trimmed = v.trim()
    if (!trimmed) return allowEmpty ? undefined : undefined
    if (Array.from(trimmed).length > maxLen) {
      throw new BookingError(400, `入力は${maxLen}文字以内で指定してください。`, 'VALIDATION_ERROR')
    }
    return trimmed
  }
  return {
    date,
    time,
    serviceId,
    quote,
    customerName: cleanOptional(customerName, 120),
    customerContact: cleanOptional(customerContact, 200),
    notes: cleanOptional(notes, 500, true),
  }
}

function parseExactStringFields<K extends string>(
  raw: unknown,
  fields: readonly K[],
): Record<K, string> {
  if (
    !isRecord(raw) ||
    Object.keys(raw).length !== fields.length ||
    !fields.every((k) => Object.hasOwn(raw, k) && typeof raw[k] === 'string')
  ) {
    throw new BookingError(400, '入力内容を確認してください。', 'VALIDATION_ERROR')
  }
  return raw as Record<K, string>
}

function parseQueryInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw === '') return fallback
  if (!/^\d+$/.test(raw)) {
    throw new BookingError(400, '数値パラメータを確認してください。', 'VALIDATION_ERROR')
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new BookingError(
      400,
      `パラメータは ${min}〜${max} の範囲で指定してください。`,
      'VALIDATION_ERROR',
    )
  }
  return n
}

function stripToPublicBooking(b: AdminBooking): Booking {
  return {
    id: b.id,
    code: b.code,
    date: b.date,
    time: b.time,
    end: b.end,
    serviceId: b.serviceId,
    serviceName: b.serviceName,
    price: b.price,
    status: b.status,
  }
}

export async function handle(
  req: Request,
  env: WorkerBindings,
  options: HandleOptions = {},
): Promise<Response> {
  const send = options.send ?? fetch
  const now = options.now ?? (() => new Date())
  const waitUntil =
    options.waitUntil ??
    ((p: Promise<unknown>) => {
      void p.catch(() => {})
    })

  const url = new URL(req.url)
  const isHttps = url.protocol === 'https:'
  const isLocal = LOOPBACK_HOSTS.has(url.hostname)
  const allowedOrigins = parseAllowedOrigins(
    req.headers.has('Origin') ? env.ALLOWED_ORIGINS : undefined,
  )
  const cors = corsHeaders(req, env, url.pathname, allowedOrigins)
  const baseHeaders = { ...securityHeaders(isHttps), ...cors }
  const json = (status: number, data: unknown, extraHeaders: Record<string, string> = {}) =>
    Response.json(data, { status, headers: { ...baseHeaders, ...extraHeaders } })

  try {
    if (!isHttps && !isLocal) {
      return json(403, { error: 'HTTPSで開いてください。', code: 'FORBIDDEN' })
    }

    const path = url.pathname
    if (cors && req.method === 'OPTIONS' && req.headers.has('Access-Control-Request-Method')) {
      // `Authorization` is not listed, so other sites cannot send the admin token.
      return new Response(null, {
        status: 204,
        headers: {
          ...baseHeaders,
          'Access-Control-Allow-Methods': 'GET, POST',
          'Access-Control-Allow-Headers': 'Content-Type, Idempotency-Key, MCP-Protocol-Version',
          'Access-Control-Max-Age': '600',
        },
      })
    }

    const schedule =
      options.config === undefined
        ? scheduleFromCompiled(DEFAULT_COMPILED_CLINIC, now)
        : scheduleFor(options.config, now)

    // Lightweight health endpoint does not require auth and never exposes secrets.
    if (req.method === 'GET' && path === '/api/health') {
      const mode = resolveAuthMode(env)
      if (!mode) {
        return json(503, {
          error: '認証設定が必要です。',
          code: 'NOT_CONFIGURED',
        })
      }
      const health: HealthInfo = {
        ok: true,
        service: 'clinic-booking-kit',
        version: APP_VERSION,
        authMode: mode,
        timezone: schedule.timezone,
      }
      return json(200, health)
    }

    const authResult = await authenticate(req, env, now)
    if (!authResult.ok) {
      const merged = new Response(authResult.response.body, authResult.response)
      for (const [k, v] of Object.entries(baseHeaders)) merged.headers.set(k, v)
      return merged
    }
    const auth: AuthContext = authResult.context

    // AI-agent discovery endpoints
    if (req.method === 'GET' && path === '/llms.txt') {
      return new Response(
        buildLlmsTxt(url.origin, schedule.info().name, schedule.timezone, auth.mode),
        {
          status: 200,
          headers: { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
        },
      )
    }
    if (req.method === 'GET' && path === '/api/openapi.json') {
      return json(200, buildOpenApiSpec(url.origin, schedule.info().name, schedule.timezone))
    }

    // Static assets (index.html, JS bundle, CSS, SVGs)
    if (!path.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return json(405, { error: 'この操作はできません。', code: 'METHOD_NOT_ALLOWED' })
      }
      const asset = await env.ASSETS.fetch(new Request(req.url, { method: req.method }))
      const isImmutableAsset =
        auth.mode === 'public' &&
        (path.startsWith('/assets/') || path.endsWith('.svg') || path.endsWith('.css'))
      const frameAncestors =
        auth.mode === 'public' ? parseFrameAncestors(env.ALLOWED_FRAME_ANCESTORS) : []
      const assetHeaders = securityHeaders(
        isHttps,
        isImmutableAsset ? 'public, max-age=3600' : 'private, no-store',
        frameAncestors,
      )
      const response = new Response(asset.body, asset)
      if (frameAncestors.length > 0) response.headers.delete('X-Frame-Options')
      for (const [k, v] of Object.entries(assetHeaders)) response.headers.set(k, v)
      return response
    }

    const enforceRate = async (kind: 'read' | 'write') => {
      const limiter = kind === 'read' ? env.READ_LIMIT : env.WRITE_LIMIT
      if (!(await limiter.limit({ key: auth.rateKey })).success) {
        throw new BookingError(
          429,
          '操作が集中しています。1分後に再度お試しください。',
          'RATE_LIMITED',
        )
      }
    }

    const buildClinicInfo = (): ClinicInfo => {
      const info = schedule.info()
      return {
        ...info,
        authMode: auth.mode,
        adminAuthRequired: auth.mode === 'public',
        ...(auth.seat ? { seat: auth.seat } : {}),
        ...(auth.expiresAt ? { expiresAt: auth.expiresAt } : {}),
      }
    }

    const getDb = () => supabase(env, auth.workspace, send)

    const actions: BookingServiceActions = {
      getClinicInfo: buildClinicInfo,

      async getAvailability(serviceId: string) {
        const info = schedule.info()
        const from = info.days[0]?.date
        const to = info.days.at(-1)?.date
        if (!from || !to)
          throw new BookingError(500, '日程を取得できませんでした。', 'INTERNAL_ERROR')
        // Validate serviceId before touching DB
        schedule.requireService(serviceId)
        const busy = await getDb().busyRange(from, to)
        return schedule.availability(serviceId, busy)
      },

      async getSlots(date: string, serviceId: string) {
        validateDate(date)
        // Validate window & serviceId before touching DB
        schedule.slots(date, serviceId, [])
        const busy = await getDb().busyRange(date, date)
        return schedule.slots(date, serviceId, busy)
      },

      async createBooking(rawInput: Record<string, unknown>, idempotencyKey?: string) {
        const parsed = parseCreateBookingFields(rawInput)
        if (idempotencyKey !== undefined && !isIdempotencyKey(idempotencyKey)) {
          throw new BookingError(
            400,
            'Idempotency-Key は 1〜128 文字の英数字・記号（_ . : -）で指定してください。',
            'VALIDATION_ERROR',
          )
        }
        schedule.requireCustomer(parsed)
        const prepared = schedule.prepare(parsed.date, parsed.time, parsed.serviceId, parsed.quote)
        const db = getDb()
        // Whoever knows the key can read the token back, so only unguessable UUID keys qualify.
        const recoverable = isUuid(idempotencyKey)
        const { token, hash, storedKey } = recoverable
          ? await deriveRetryCredentials(
              env.SUPABASE_SECRET_KEY ?? '',
              auth.workspace,
              idempotencyKey,
            )
          : { ...(await generateCancelToken()), storedKey: idempotencyKey }
        const { booking, replayed } = await db.create(prepared, {
          customerName: parsed.customerName,
          customerContact: parsed.customerContact,
          notes: parsed.notes,
          cancelTokenHash: hash,
          idempotencyKey: storedKey,
        })
        const publicBooking: CreatedBooking =
          replayed && !recoverable
            ? stripToPublicBooking(booking)
            : { ...stripToPublicBooking(booking), cancelToken: token }
        if (!replayed) {
          waitUntil(
            dispatchWebhook(
              env,
              {
                event: 'booking.created',
                occurredAt: now().toISOString(),
                booking: stripToPublicBooking(booking),
              },
              send,
            ),
          )
        }
        return { booking: publicBooking, replayed }
      },

      async cancelByToken(rawToken: unknown) {
        if (!isCancelToken(rawToken)) {
          throw new BookingError(
            400,
            'キャンセル用トークンを確認してください。',
            'VALIDATION_ERROR',
          )
        }
        const tokenHash = await hashToken(rawToken)
        const cancelled = await getDb().cancelByToken(tokenHash, schedule.currentZonedNow())
        waitUntil(
          dispatchWebhook(
            env,
            {
              event: 'booking.cancelled',
              occurredAt: now().toISOString(),
              booking: cancelled,
            },
            send,
          ),
        )
        return cancelled
      },

      async adminListBookings(
        rawDate: unknown,
        rawLimit?: unknown,
        rawOffset?: unknown,
        rawActiveOnly?: unknown,
      ) {
        if (typeof rawDate !== 'string') {
          throw new BookingError(400, '日付を YYYY-MM-DD で指定してください。', 'INVALID_DATE')
        }
        validateDate(rawDate)
        const limit =
          rawLimit === undefined
            ? 50
            : typeof rawLimit === 'number' &&
                Number.isInteger(rawLimit) &&
                rawLimit >= 1 &&
                rawLimit <= 200
              ? rawLimit
              : (() => {
                  throw new BookingError(
                    400,
                    'limit は 1〜200 の整数で指定してください。',
                    'VALIDATION_ERROR',
                  )
                })()
        const offset =
          rawOffset === undefined
            ? 0
            : typeof rawOffset === 'number' && Number.isInteger(rawOffset) && rawOffset >= 0
              ? rawOffset
              : (() => {
                  throw new BookingError(
                    400,
                    'offset は 0 以上の整数で指定してください。',
                    'VALIDATION_ERROR',
                  )
                })()
        const activeOnly =
          rawActiveOnly === undefined
            ? false
            : typeof rawActiveOnly === 'boolean'
              ? rawActiveOnly
              : (() => {
                  throw new BookingError(
                    400,
                    'activeOnly は真偽値で指定してください。',
                    'VALIDATION_ERROR',
                  )
                })()
        return getDb().listPage(rawDate, { limit, offset, activeOnly })
      },

      async adminCancelBooking(rawId: unknown) {
        if (!isUuid(rawId)) {
          throw new BookingError(400, '予約IDを確認してください。', 'VALIDATION_ERROR')
        }
        const cancelled = await getDb().cancelById(rawId, schedule.currentZonedNow())
        waitUntil(
          dispatchWebhook(
            env,
            {
              event: 'booking.cancelled',
              occurredAt: now().toISOString(),
              booking: stripToPublicBooking(cancelled),
            },
            send,
          ),
        )
        return cancelled
      },

      async adminEraseCustomer(rawId: unknown) {
        if (!isUuid(rawId)) {
          throw new BookingError(400, '予約IDを確認してください。', 'VALIDATION_ERROR')
        }
        return getDb().eraseCustomer(rawId, schedule.currentZonedNow())
      },
    }

    // Stateless MCP JSON-RPC 2.0 endpoint: no SSE stream to GET and no session to DELETE
    if (path === '/api/mcp' && req.method !== 'POST') {
      return json(
        405,
        { error: 'この操作はできません。', code: 'METHOD_NOT_ALLOWED' },
        { Allow: 'POST' },
      )
    }
    if (req.method === 'POST' && path === '/api/mcp') {
      assertWriteOrigin(req, auth, allowedOrigins)
      const payload = await readJsonBody(req)
      const result = await handleMcpPayload(payload, auth, actions, enforceRate)
      if (result.status === 202) {
        return new Response(null, { status: 202, headers: baseHeaders })
      }
      return json(result.status, result.body)
    }

    // Standard REST endpoints
    if (req.method === 'GET' && path === '/api/clinic') {
      await enforceRate('read')
      return json(200, actions.getClinicInfo())
    }

    if (req.method === 'GET' && path === '/api/availability') {
      await enforceRate('read')
      const keys = Array.from(url.searchParams.keys())
      if (
        keys.some((k) => k !== 'serviceId') ||
        url.searchParams.getAll('serviceId').length !== 1
      ) {
        throw new BookingError(400, 'メニューの指定を確認してください。', 'VALIDATION_ERROR')
      }
      const serviceId = url.searchParams.get('serviceId') ?? ''
      return json(200, await actions.getAvailability(serviceId))
    }

    if (req.method === 'GET' && path === '/api/slots') {
      await enforceRate('read')
      const allowed = ['date', 'serviceId']
      if (
        Array.from(url.searchParams.keys()).some((k) => !allowed.includes(k)) ||
        allowed.some((k) => url.searchParams.getAll(k).length !== 1)
      ) {
        throw new BookingError(
          400,
          '日付またはメニューの指定を確認してください。',
          'VALIDATION_ERROR',
        )
      }
      return json(
        200,
        await actions.getSlots(
          url.searchParams.get('date') ?? '',
          url.searchParams.get('serviceId') ?? '',
        ),
      )
    }

    if (req.method === 'POST' && path === '/api/bookings') {
      await enforceRate('write')
      assertWriteOrigin(req, auth, allowedOrigins)
      const body = await readJsonBody(req)
      if (!isRecord(body)) {
        throw new BookingError(400, '入力内容を確認してください。', 'VALIDATION_ERROR')
      }
      const rawKey = req.headers.get('Idempotency-Key')?.trim()
      const idempotencyKey = rawKey ? rawKey : undefined
      const { booking, replayed } = await actions.createBooking(body, idempotencyKey)
      return json(replayed ? 200 : 201, booking, replayed ? { 'Idempotent-Replayed': 'true' } : {})
    }

    if (req.method === 'POST' && path === '/api/bookings/cancel') {
      await enforceRate('write')
      assertWriteOrigin(req, auth, allowedOrigins)
      const body = await readJsonBody(req)
      const { cancelToken } = parseExactStringFields(body, ['cancelToken'])
      return json(200, await actions.cancelByToken(cancelToken))
    }

    if (req.method === 'GET' && path === '/api/admin/bookings') {
      requireAdmin(auth)
      await enforceRate('read')
      const allowed = ['date', 'limit', 'offset', 'activeOnly']
      if (
        Array.from(url.searchParams.keys()).some((k) => !allowed.includes(k)) ||
        url.searchParams.getAll('date').length !== 1
      ) {
        throw new BookingError(400, '日付とページ指定を確認してください。', 'VALIDATION_ERROR')
      }
      const date = url.searchParams.get('date') ?? ''
      const limit = parseQueryInt(url.searchParams.get('limit'), 50, 1, 200)
      const offset = parseQueryInt(url.searchParams.get('offset'), 0, 0, 100_000)
      const activeOnlyRaw = url.searchParams.get('activeOnly')
      if (activeOnlyRaw !== null && activeOnlyRaw !== 'true' && activeOnlyRaw !== 'false') {
        throw new BookingError(
          400,
          'activeOnly は true または false で指定してください。',
          'VALIDATION_ERROR',
        )
      }
      const activeOnly = activeOnlyRaw === 'true'
      return json(200, await actions.adminListBookings(date, limit, offset, activeOnly))
    }

    if (req.method === 'POST' && path === '/api/admin/bookings/cancel') {
      requireAdmin(auth)
      await enforceRate('write')
      assertWriteOrigin(req, auth, allowedOrigins)
      const body = await readJsonBody(req)
      const { id } = parseExactStringFields(body, ['id'])
      return json(200, await actions.adminCancelBooking(id))
    }

    if (req.method === 'POST' && path === '/api/admin/bookings/erase-customer') {
      requireAdmin(auth)
      await enforceRate('write')
      assertWriteOrigin(req, auth, allowedOrigins)
      const body = await readJsonBody(req)
      const { id } = parseExactStringFields(body, ['id'])
      return json(200, await actions.adminEraseCustomer(id))
    }

    return json(404, { error: '該当する操作がありません。', code: 'NOT_FOUND' })
  } catch (error) {
    if (error instanceof BookingError) {
      if (error.status >= 500) {
        logError('worker.handled_server_error', {
          status: error.status,
          code: error.code,
          method: req.method,
          path: url.pathname,
        })
      }
      return json(
        error.status,
        { error: error.message, code: error.code },
        error.status === 429 ? { 'Retry-After': '60' } : {},
      )
    }
    logError('worker.unhandled_error', {
      method: req.method,
      path: url.pathname,
      errorName: error instanceof Error ? error.name : 'unknown',
    })
    return json(500, {
      error: '処理を完了できませんでした。しばらく待ってから台帳を確認してください。',
      code: 'INTERNAL_ERROR',
    })
  }
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return handle(request, env, { waitUntil: (promise) => ctx.waitUntil(promise) })
  },
} satisfies ExportedHandler<Env>
