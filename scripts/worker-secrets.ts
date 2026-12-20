import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readWorkshop } from '../src/access.ts'
import { isValidSupabaseKey, isValidSupabaseUrl } from '../src/supabase.ts'

const {
  RUNNER_TEMP,
  SUPABASE_URL,
  SUPABASE_PROJECT_REF,
  SUPABASE_SECRET_KEY,
  ADMIN_API_TOKEN,
  WORKSHOP_ACCESS,
  WEBHOOK_URL,
  WEBHOOK_SECRET,
} = process.env

if (!RUNNER_TEMP) {
  throw new Error('RUNNER_TEMP を確認してください。')
}

const resolvedUrl =
  SUPABASE_URL?.trim() ||
  (SUPABASE_PROJECT_REF && /^[a-z0-9]{20}$/.test(SUPABASE_PROJECT_REF)
    ? `https://${SUPABASE_PROJECT_REF}.supabase.co`
    : '')

if (!isValidSupabaseUrl(resolvedUrl)) {
  throw new Error('SUPABASE_URL または SUPABASE_PROJECT_REF を確認してください。')
}
if (!isValidSupabaseKey(SUPABASE_SECRET_KEY)) {
  throw new Error('SUPABASE_SECRET_KEY が未設定または形式が不正です。')
}

const secrets: Record<string, string> = {
  SUPABASE_URL: resolvedUrl,
  SUPABASE_SECRET_KEY,
}

if (ADMIN_API_TOKEN?.trim()) {
  if (ADMIN_API_TOKEN.trim().length < 16) {
    throw new Error('ADMIN_API_TOKEN は16文字以上で指定してください。')
  }
  secrets.ADMIN_API_TOKEN = ADMIN_API_TOKEN.trim()
}

if (WORKSHOP_ACCESS?.trim()) {
  const workshop = readWorkshop(WORKSHOP_ACCESS)
  if (!workshop || Date.parse(workshop.expiresAt) <= Date.now()) {
    throw new Error('WORKSHOP_ACCESS が形式不正、または有効期限切れです。')
  }
  secrets.WORKSHOP_ACCESS = JSON.stringify(workshop)
}

if (!secrets.ADMIN_API_TOKEN && !secrets.WORKSHOP_ACCESS) {
  throw new Error('ADMIN_API_TOKEN または WORKSHOP_ACCESS のいずれかを設定してください。')
}

if (WEBHOOK_URL?.trim()) secrets.WEBHOOK_URL = WEBHOOK_URL.trim()
if (WEBHOOK_SECRET?.trim()) secrets.WEBHOOK_SECRET = WEBHOOK_SECRET.trim()

writeFileSync(join(RUNNER_TEMP, 'worker-secrets.json'), JSON.stringify(secrets), {
  mode: 0o600,
  flag: 'wx',
})
