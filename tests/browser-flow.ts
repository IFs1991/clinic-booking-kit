// Local headless browser E2E flow injected only during `npm run test:browser`.
export {}

async function waitFor(selector: string, text = '') {
  const start = Date.now()
  while (Date.now() - start < 8000) {
    const el = document.querySelector(selector)
    if (
      el instanceof HTMLElement &&
      el.getClientRects().length &&
      (el.textContent ?? '').includes(text)
    ) {
      return el
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(
    `画面が更新されませんでした ${selector} ${text} ${document.getElementById('error')?.textContent}`,
  )
}

async function confirmBooking() {
  const slot = await waitFor('#slots button:enabled')
  slot.click()
  const review = await waitFor('#review:enabled')
  review.click()
  const apply = await waitFor('#modal[open] #apply:enabled', '予約を確定')
  apply.click()
}

async function fill(id: string, value: string) {
  const input = await waitFor(`#${id}`)
  if (!(input instanceof HTMLInputElement)) throw new Error(`${id} は入力欄ではありません`)
  input.value = value
}

async function expectReviewBlocked(message: string, focusId: string) {
  const review = await waitFor('#review:enabled')
  review.click()
  await waitFor('#customerError', message)
  if (document.querySelector('#modal[open]')) throw new Error('未入力のまま確認画面が開きました')
  if (document.activeElement?.id !== focusId) throw new Error(`${focusId} に移動しません`)
}

async function run() {
  // 0. Required customer fields are marked, and missing ones stop before the confirm dialog
  await waitFor('#customerNameMark', '必須')
  await waitFor('#customerContactMark', '必須')
  const firstSlot = await waitFor('#slots button:enabled')
  firstSlot.click()
  await expectReviewBlocked('お名前とご連絡先', 'customerName')
  await fill('customerName', 'ブラウザ テスト')
  await expectReviewBlocked('ご連絡先', 'customerContact')
  await fill('customerContact', 'browser@example.com')

  // 1. Server updates price right before first submit -> QUOTE_STALE 409
  await confirmBooking()
  await waitFor('#error', 'メニューが変更')
  const close = await waitFor('#modal #apply:enabled', '閉じる')
  close.click()
  await waitFor('#slots button:enabled')

  const price = document.getElementById('price')?.textContent?.trim()
  if (!price) throw new Error('料金が表示されません')

  // Customer fields survive the refresh, so the updated terms can be confirmed right away
  await confirmBooking()

  // The booking was saved but its response was lost: retrying must recover the same booking
  await waitFor('#error', '予約できたか確認できませんでした')
  const retry = await waitFor('#modal[open] #apply:enabled', 'もう一度確認する')
  retry.click()

  // Lost again: closing the dialog keeps the selection, and confirming again is still a retry
  await waitFor('#error', '予約できたか確認できませんでした')
  const leave = await waitFor('#modal[open] #back:enabled')
  leave.click()
  await waitFor('#notice', '予約できたか確認できていません')
  const reviewAgain = await waitFor('#review:enabled')
  reviewAgain.click()
  const applyAgain = await waitFor('#modal[open] #apply:enabled', '予約を確定')
  applyAgain.click()

  // A rate-limited retry says nothing about the first request, so it must stay retryable
  await waitFor('#error', '操作が集中しています')
  const retryLimited = await waitFor('#modal[open] #apply:enabled', 'もう一度確認する')
  retryLimited.click()

  // 2. Receipt shows updated price, cancelToken, receipt copy & .ics download tools
  await waitFor('#details', price)
  const tokenEl = await waitFor('#receiptToken')
  const token = (tokenEl.textContent ?? '').trim()
  if (token.length < 32) throw new Error('キャンセル用トークンが表示されません')
  await waitFor('#copyReceipt', '控えをコピー')
  await waitFor('#downloadIcs', '.ics')
  const backBtn = await waitFor('#modal #back:enabled')
  backBtn.click()

  // 3. Closing receipt modal keeps in-memory banner to reopen receipt anytime
  const reopenBtn = await waitFor('#reopenReceipt', '控えを再表示')
  reopenBtn.click()
  await waitFor('#modal[open] #receiptToken', token)
  const closeAgain = await waitFor('#modal #back:enabled')
  closeAgain.click()

  // 4. Deep-link #cancel?token=... opens cancel tab, pre-fills token, and strips token from URL hash
  window.location.hash = `#cancel?token=${encodeURIComponent(token)}`
  const cancelInput = await waitFor('#cancelTokenInput')
  if (!(cancelInput instanceof HTMLInputElement) || cancelInput.value !== token) {
    throw new Error('キャンセル用トークンがディープリンクから反映されませんでした')
  }
  if (window.location.hash !== '#cancel') {
    throw new Error(`ハッシュからトークンが除去されていません: ${window.location.hash}`)
  }

  // 5. Open the ledger by its URL -> authenticate -> test day navigation & cancel booking
  window.location.hash = '#admin'
  const tokenInput = await waitFor('#adminTokenInput')
  if (tokenInput instanceof HTMLInputElement) tokenInput.value = 'browser-test-admin-token-1234'
  const loginBtn = await waitFor('#adminLoginBtn')
  loginBtn.click()

  // The tab shows up after login and opens the day chosen in the form, where the booking is
  await waitFor('#ledgerContent')
  const formTab = await waitFor('#formTab')
  formTab.click()
  await waitFor('#formPage')
  const bookTab = await waitFor('#bookTab')
  bookTab.click()

  await waitFor('#bookings .booked', 'ブラウザ テスト')
  const bookDateEl = document.getElementById('bookDate')
  if (!(bookDateEl instanceof HTMLInputElement)) throw new Error('bookDate が見つかりません')
  const bookedDate = bookDateEl.value
  const nextDayBtn = await waitFor('#nextDay')
  nextDayBtn.click()
  await waitFor('#bookings .empty')
  const prevDayBtn = await waitFor('#prevDay')
  prevDayBtn.click()
  await waitFor('#bookings .booked', 'ブラウザ テスト')
  if (bookDateEl.value !== bookedDate) throw new Error('前後日移動後の日付が一致しません')

  const cancelBtn = await waitFor('#bookings .booked button')
  cancelBtn.click()
  const confirmCancel = await waitFor('#modal[open] #apply:enabled', 'キャンセルを確定')
  confirmCancel.click()
  await waitFor('#bookings .cancelled', '取消済み')

  // 6. A cancelled booking no longer needs the customer's details, so staff can erase them
  const eraseBtn = await waitFor('#bookings .cancelled button', '個人情報を削除')
  eraseBtn.click()
  await waitFor('#modal[open] #details', '元に戻せません')
  const confirmErase = await waitFor('#modal[open] #apply:enabled', '削除を確定')
  confirmErase.click()
  await waitFor('#notice', '個人情報を削除しました')
  const erasedRow = await waitFor('#bookings .cancelled', '取消済み')
  if (erasedRow.textContent?.includes('ブラウザ テスト')) throw new Error('氏名が残っています')
  await waitFor('#bookings .cancelled .customer', 'お名前なし')
  if (erasedRow.querySelector('button')) throw new Error('削除後もボタンが残っています')
  await waitFor('#count', '予約中 0件')
}

try {
  await run()
  document.title = 'PASS'
} catch (error) {
  document.title = error instanceof Error ? error.message : 'FAIL'
} finally {
  await fetch('/test/done', { method: 'POST' })
}
