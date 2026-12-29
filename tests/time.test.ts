import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hasStarted } from '../src/shared/time.ts'

test('予約の開始時刻を過ぎたかを、院のタイムゾーンで分単位に判定する', () => {
  const now = new Date('2027-02-01T05:00:30Z') // 東京 14:00:30、ニューヨーク 00:00:30
  const at = (date: string, time: string, timeZone = 'Asia/Tokyo') =>
    hasStarted({ date, time }, timeZone, now)

  assert.equal(at('2027-02-01', '13:59'), true)
  assert.equal(at('2027-02-01', '14:01'), false)
  // サーバーは開始と同じ分のうちはキャンセルを受け付ける。
  assert.equal(at('2027-02-01', '14:00'), false)
  assert.equal(at('2027-01-31', '18:00'), true)
  assert.equal(at('2027-02-02', '09:00'), false)

  assert.equal(at('2027-02-01', '09:00', 'America/New_York'), false)
  assert.equal(at('2027-01-31', '23:59', 'America/New_York'), true)
})
