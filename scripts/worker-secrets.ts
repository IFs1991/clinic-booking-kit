import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readWorkshop } from '../src/access.ts'

const { RUNNER_TEMP, SUPABASE_PROJECT_REF, SUPABASE_SECRET_KEY, WORKSHOP_ACCESS } = process.env
if (!RUNNER_TEMP || !SUPABASE_PROJECT_REF || !/^[a-z0-9]{20}$/.test(SUPABASE_PROJECT_REF)) {
  throw new Error('講座専用の SUPABASE_PROJECT_REF と作業ディレクトリを確認してください。')
}
if (!SUPABASE_SECRET_KEY || !/^sb_secret_\S{20,}$/.test(SUPABASE_SECRET_KEY)) {
  throw new Error('SUPABASE_SECRET_KEY が未設定または形式が不正です。')
}
const workshop = readWorkshop(WORKSHOP_ACCESS)
if (!workshop || Date.parse(workshop.expiresAt) <= Date.now()) {
  throw new Error('WORKSHOP_ACCESS が未設定、形式不正、または有効期限切れです。')
}
writeFileSync(join(RUNNER_TEMP,'workshop-secrets.json'), JSON.stringify({
  SUPABASE_URL: 'https://' + SUPABASE_PROJECT_REF + '.supabase.co',
  SUPABASE_SECRET_KEY, WORKSHOP_ACCESS:JSON.stringify(workshop),
}), { mode: 0o600, flag: 'wx' })
