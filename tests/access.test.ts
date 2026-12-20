import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import { identify, readWorkshop, seatName } from '../src/access.ts'

test('講師の発行コマンドで10席を分離し、無効化と再発行ができる', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kit-seats-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'clinic-booking-access')
  const issue = () => {
    const previous = new Set(existsSync(dir) ? readdirSync(dir) : [])
    const output = execFileSync(
      process.execPath,
      [fileURLToPath(new URL('../scripts/seats.ts', import.meta.url)), '10', '24'],
      { encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root } },
    )
    const session = readdirSync(dir).find((f) => !previous.has(f))
    assert.ok(session, '新しい認証情報のフォルダがありません。')
    const folder = join(dir, session)
    const config = readWorkshop(readFileSync(join(folder, 'worker.txt'), 'utf8'))
    assert.ok(config)
    assert.ok(!output.includes(config.key))
    return { folder, config, output }
  }
  const a = issue()
  const workspaces = new Set<string>()
  const headers: string[] = []
  for (let n = 1; n <= 10; n++) {
    const name = seatName(n)
    const content = readFileSync(join(a.folder, name + '.txt'), 'utf8')
    const pass = content.match(/パスワード\s+(\S+)/)?.[1]
    assert.ok(pass && !a.output.includes(pass) && !content.includes(a.config.key))
    const header = 'Basic ' + btoa(name + ':' + pass)
    headers.push(header)
    const seat = await identify(header, a.config)
    assert.ok(seat)
    assert.equal(seat.name, name)
    workspaces.add(seat.workspace)
    assert.equal(await identify('Basic ' + btoa(seatName(n + 1) + ':' + pass), a.config), null)
  }
  assert.equal(workspaces.size, 10)
  assert.equal(await identify(headers[1], { ...a.config, disabled: [2] }), null)
  assert.ok(await identify(headers[0], { ...a.config, disabled: [2] }))
  const b = issue()
  assert.equal(await identify(headers[0], b.config), null)
})

test('設定不備では認証を許可しない', () => {
  for (const v of [
    undefined,
    '',
    'invalid',
    '{}',
    'null',
    '{"key":"invalid","seats":0,"disabled":[],"expiresAt":"none"}',
  ]) {
    assert.equal(readWorkshop(v), null)
  }
})
