import { logError } from './logger.ts'
import type { Booking } from './shared/types.ts'
import type { Send } from './supabase.ts'

export type WebhookEnv = {
  WEBHOOK_URL?: string
  WEBHOOK_SECRET?: string
}

export type BookingWebhookEvent = {
  event: 'booking.created' | 'booking.cancelled'
  occurredAt: string
  booking: Booking
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

function isValidWebhookUrl(raw: string | undefined): raw is string {
  if (!raw) return false
  try {
    const u = new URL(raw)
    if (u.username || u.password) return false
    if (u.protocol === 'https:') return Boolean(u.hostname)
    if (u.protocol === 'http:') return LOOPBACK_HOSTS.has(u.hostname)
    return false
  } catch {
    return false
  }
}

async function signPayload(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(body))
  const hex = Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('')
  return `sha256=${hex}`
}

/**
 * Best-effort async webhook dispatcher. Never throws into the booking request path;
 * attach to `ctx.waitUntil(...)` in Cloudflare Workers.
 */
export async function dispatchWebhook(
  env: WebhookEnv,
  event: BookingWebhookEvent,
  send: Send = fetch,
): Promise<void> {
  const url = env.WEBHOOK_URL?.trim()
  if (!url) return
  if (!isValidWebhookUrl(url)) {
    logError('webhook.invalid_url', { event: event.event })
    return
  }
  const body = JSON.stringify(event)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Clinic-Event': event.event,
  }
  const secret = env.WEBHOOK_SECRET?.trim()
  if (secret) {
    headers['X-Clinic-Signature'] = await signPayload(secret, body)
  }
  try {
    const res = await send(url, {
      method: 'POST',
      // workerd rejects 'error'; 'manual' does not follow, and a 3xx is logged as delivery_failed.
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
      headers,
      body,
    })
    if (!res.ok) {
      logError('webhook.delivery_failed', { event: event.event, httpStatus: res.status })
    }
  } catch (error) {
    logError('webhook.network_error', {
      event: event.event,
      errorName: error instanceof Error ? error.name : 'unknown',
    })
  }
}
