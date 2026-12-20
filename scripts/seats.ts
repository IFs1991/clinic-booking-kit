import { createHmac, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { credentialMessage, seatName, type Workshop } from '../src/access.ts'

const seats = Number(process.argv[2] ?? 10)
const hours = Number(process.argv[3] ?? 24)
if (
  process.argv.length > 4 ||
  !Number.isSafeInteger(seats) ||
  seats < 1 ||
  !Number.isSafeInteger(hours) ||
  hours < 1 ||
  !Number.isFinite(new Date(Date.now() + hours * 3600000).getTime())
) {
  throw new Error('席数と有効時間を正の整数で指定してください。例 npm run seats -- 10 24')
}
const setup: Workshop = {
  key: randomBytes(32).toString('hex'),
  seats,
  expiresAt: new Date(Date.now() + hours * 3600000).toISOString(),
  disabled: [],
}
const root = join(homedir(), 'clinic-booking-access')
mkdirSync(root, { mode: 0o700, recursive: true })
const folder = mkdtempSync(join(root, 'session-'))
const save = (name: string, value: string) =>
  writeFileSync(join(folder, name), value, { mode: 0o600, flag: 'wx' })

for (let i = 1; i <= seats; i++) {
  const name = seatName(i)
  const pass = createHmac('sha256', setup.key)
    .update(credentialMessage(name, setup.expiresAt))
    .digest('base64url')
  save(
    name + '.txt',
    [
      'Clinic Booking Kit | 講座用・本人限り',
      'ユーザー名  ' + name,
      'パスワード  ' + pass,
      '有効期限（日本時間）  ' +
        new Date(setup.expiresAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }),
      '架空のデータだけを使い、終了したらプライベートウィンドウをすべて閉じてください。',
      '',
    ].join('\n'),
  )
}
save('worker.txt', JSON.stringify(setup))
console.log('発行先  ' + folder)
console.log('各人に自分の席のファイルだけを渡してください。worker.txt は講師専用です。')
console.log(
  '有効期限（日本時間）  ' +
    new Date(setup.expiresAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }),
)
