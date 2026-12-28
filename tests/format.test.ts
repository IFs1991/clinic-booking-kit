import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatDate, formatWeekday } from '../src/shared/format.ts'

test('日付と曜日を clinic.json の locale で表示する', () => {
  assert.equal(formatDate('2027-02-01', 'ja-JP'), '2月1日(月)')
  assert.equal(formatDate('2027-02-01', 'ja-JP', { year: true }), '2027年2月1日(月)')
  assert.equal(formatWeekday('2027-02-01', 'ja-JP'), '月')

  assert.equal(formatDate('2027-02-01', 'en-US'), 'Mon, February 1')
  assert.equal(formatDate('2027-02-01', 'en-US', { year: true }), 'Mon, February 1, 2027')
  assert.equal(formatWeekday('2027-02-01', 'en-US'), 'Mon')
})
