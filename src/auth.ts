import { identify, readWorkshop } from './access.ts'
import { BookingError } from './errors.ts'
import { logWarn } from './logger.ts'
import type { AuthMode } from './shared/types.ts'
import { isUuid } from './shared/validation.ts'

export const DEFAULT_WORKSPACE_ID = '10000000-0000-4000-8000-000000000001'
const ZERO_UUID = '00000000-0000-0000-8000-000000000000'

export type RateLimiterBinding = {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export type AuthEnv = {
  AUTH_MODE?: string
  ADMIN_API_TOKEN?: string
  DEFAULT_WORKSPACE_ID?: string
  WORKSHOP_ACCESS?: string
  ALLOWED_ORIGINS?: string
  ALLOWED_FRAME_ANCESTORS?: string
  AUTH_LIMIT: RateLimiterBinding
}

export type AuthContext = {
  mode: AuthMode
  workspace: string
  isAdmin: boolean
  seat?: string
  expiresAt?: string
  rateKey: string
}

const encode = (s: string) => new TextEncoder().encode(s)

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Constant-time secret verification using pure W3C Web Crypto (works identically
 * in Cloudflare Workers and Node.js without leaking length or byte timing).
 */
export async function verifySecret(provided: string, expected: string): Promise<boolean> {
  if (!expected) return false
  const ephemeral = new Uint8Array(32)
  crypto.getRandomValues(ephemeral)
  const key = await crypto.subtle.importKey(
    'raw',
    ephemeral,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
  const mac = await crypto.subtle.sign('HMAC', key, encode(expected))
  return crypto.subtle.verify('HMAC', key, mac, encode(provided))
}

export async function hashToken(token: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', encode(token)))
}

export async function generateCancelToken(): Promise<{ token: string; hash: string }> {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  const token = toBase64Url(bytes)
  const hash = await hashToken(token)
  return { token, hash }
}

/**
 * Derive the cancel token from the retry key so a replay can return the same token
 * even though the database stores only its hash. The stored key is derived from the same
 * secret: the database never holds the raw key, and a replay can only match a booking
 * whose token this secret still reproduces.
 */
export async function deriveRetryCredentials(
  secret: string,
  workspace: string,
  idempotencyKey: string,
): Promise<{ token: string; hash: string; storedKey: string }> {
  const key = await crypto.subtle.importKey(
    'raw',
    encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const derive = (purpose: string) =>
    crypto.subtle.sign('HMAC', key, encode(`clinic/${purpose}/v1/${workspace}/${idempotencyKey}`))
  const token = toBase64Url(new Uint8Array(await derive('cancel-token')))
  return {
    token,
    hash: await hashToken(token),
    storedKey: `v1:${toHex(await derive('idempotency-key'))}`,
  }
}

export function resolveAuthMode(
  env: Pick<AuthEnv, 'AUTH_MODE' | 'ADMIN_API_TOKEN' | 'WORKSHOP_ACCESS'>,
): AuthMode | null {
  const explicit = env.AUTH_MODE?.trim().toLowerCase()
  if (explicit === 'public') return 'public'
  if (explicit === 'workshop') return 'workshop'
  if (env.WORKSHOP_ACCESS?.trim() && !env.ADMIN_API_TOKEN?.trim()) return 'workshop'
  if (env.ADMIN_API_TOKEN?.trim()) return 'public'
  return null
}

function parseBearerToken(header: string | null): string | null {
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

function resolveWorkspaceId(raw: string | undefined): string {
  const trimmed = raw?.trim()
  if (!trimmed) return DEFAULT_WORKSPACE_ID
  if (!isUuid(trimmed) || trimmed.toLowerCase() === ZERO_UUID) {
    throw new BookingError(
      503,
      'DEFAULT_WORKSPACE_ID の設定が不正です。有効な UUID を指定してください。',
      'NOT_CONFIGURED',
    )
  }
  return trimmed.toLowerCase()
}

async function enforceAuthLimit(env: AuthEnv, clientIp: string): Promise<void> {
  if (!(await env.AUTH_LIMIT.limit({ key: `clinic-auth:${clientIp}` })).success) {
    throw new BookingError(429, '操作が集中しています。1分後に再度お試しください。', 'RATE_LIMITED')
  }
}

export async function authenticate(
  req: Request,
  env: AuthEnv,
  now: () => Date,
): Promise<{ ok: true; context: AuthContext } | { ok: false; response: Response }> {
  const mode = resolveAuthMode(env)
  if (!mode) {
    throw new BookingError(
      503,
      '認証設定が必要です。ADMIN_API_TOKEN（通常運用）または WORKSHOP_ACCESS（講座モード）を設定してください。',
      'NOT_CONFIGURED',
    )
  }

  const clientIp = req.headers.get('CF-Connecting-IP') || 'local'

  if (mode === 'workshop') {
    const workshop = readWorkshop(env.WORKSHOP_ACCESS)
    if (!workshop) {
      throw new BookingError(503, '講座用の設定が必要です。', 'NOT_CONFIGURED')
    }
    if (now().getTime() >= Date.parse(workshop.expiresAt)) {
      throw new BookingError(403, '講座の有効期限が切れました。', 'FORBIDDEN')
    }
    const authHeader = req.headers.get('Authorization')
    const seat = await identify(authHeader, workshop)
    if (!seat) {
      // Only failures count here: seat passwords are generated 256-bit values, and a whole
      // classroom shares one IP, so counting valid requests would lock students out.
      if (authHeader) await enforceAuthLimit(env, clientIp)
      return {
        ok: false,
        response: Response.json(
          {
            error: '個別に配布されたユーザー名とパスワードを入力してください。',
            code: 'UNAUTHORIZED',
          },
          {
            status: 401,
            headers: { 'WWW-Authenticate': 'Basic realm="Clinic Workshop"' },
          },
        ),
      }
    }
    return {
      ok: true,
      context: {
        mode: 'workshop',
        workspace: seat.workspace,
        isAdmin: true,
        seat: seat.name,
        expiresAt: workshop.expiresAt,
        rateKey: seat.workspace,
      },
    }
  }

  // Public starter mode: open public booking + Bearer-protected admin routes.
  const adminToken = env.ADMIN_API_TOKEN?.trim() ?? ''
  if (adminToken.length < 16) {
    throw new BookingError(
      503,
      'ADMIN_API_TOKEN は16文字以上の安全なトークンを設定してください。',
      'NOT_CONFIGURED',
    )
  }
  const workspace = resolveWorkspaceId(env.DEFAULT_WORKSPACE_ID)
  const authHeader = req.headers.get('Authorization')
  let isAdmin = false
  if (authHeader) {
    // Count every attempt before verifying: this token is chosen by the operator, and checking
    // the limit only on failure would still let a correct guess through once it is exhausted.
    await enforceAuthLimit(env, clientIp)
    const bearer = parseBearerToken(authHeader)
    if (!bearer || !(await verifySecret(bearer, adminToken))) {
      throw new BookingError(401, '管理者トークンが正しくありません。', 'UNAUTHORIZED')
    }
    isAdmin = true
  }

  return {
    ok: true,
    context: {
      mode: 'public',
      workspace,
      isAdmin,
      rateKey: isAdmin ? `admin:${workspace}` : `ip:${clientIp}`,
    },
  }
}

export function requireAdmin(context: AuthContext): void {
  if (!context.isAdmin) {
    throw new BookingError(401, '管理操作には管理者トークンが必要です。', 'UNAUTHORIZED')
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * Strictly validates a list of trusted origins from an environment variable.
 * Accepts comma- or whitespace-separated HTTPS origins (plus loopback HTTP for local testing).
 * Rejects wildcards, paths, credentials, and CSP injection characters.
 */
function parseOrigins(raw: string | undefined, invalidEvent: string): Set<string> {
  const valid = new Set<string>()
  if (!raw) return valid
  for (const token of raw.split(/[\s,]+/).filter(Boolean)) {
    try {
      const parsed = new URL(token)
      const isAllowedProtocol =
        parsed.protocol === 'https:' ||
        (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))
      if (
        !isAllowedProtocol ||
        parsed.username ||
        parsed.password ||
        parsed.pathname !== '/' ||
        parsed.search ||
        parsed.hash ||
        token.includes('*')
      ) {
        logWarn(invalidEvent, { reason: 'rejected_origin' })
        continue
      }
      valid.add(parsed.origin)
    } catch {
      logWarn(invalidEvent, { reason: 'parse_error' })
    }
  }
  return valid
}

/** Browser origins, besides this site, that may call the public booking API. */
export const parseAllowedOrigins = (raw: string | undefined): Set<string> =>
  parseOrigins(raw, 'config.invalid_allowed_origin')

/** Origins allowed to embed the public booking page in an iframe. */
export const parseFrameAncestors = (raw: string | undefined): string[] =>
  Array.from(parseOrigins(raw, 'config.invalid_frame_ancestor'))

export function assertWriteOrigin(
  req: Request,
  context: AuthContext,
  allowedOrigins: Set<string>,
): void {
  const origin = req.headers.get('Origin')
  const expectedOrigin = new URL(req.url).origin

  if (context.mode === 'workshop') {
    // Workshop mode uses browser Basic Auth (ambient credential), so strict CSRF checks always apply.
    const hasCustomHeader =
      req.headers.get('X-Clinic-Request') === '1' || req.headers.get('X-Clinic-Demo') === '1'
    if (!hasCustomHeader || origin !== expectedOrigin) {
      throw new BookingError(403, '予約画面から操作してください。', 'FORBIDDEN')
    }
    return
  }

  // Public starter mode: browsers send Origin on POST; non-browser API clients / AI agents omit Origin.
  if (origin && origin !== expectedOrigin && !allowedOrigins.has(origin)) {
    throw new BookingError(403, '許可されていないオリジンからのリクエストです。', 'FORBIDDEN')
  }
}
