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

async function run() {
  // 1. Server updates price right before first submit -> QUOTE_STALE 409
  await confirmBooking()
  await waitFor('#error', 'メニューが変更')
  const close = await waitFor('#modal #apply:enabled', '閉じる')
  close.click()
  await waitFor('#slots button:enabled')

  const price = document.getElementById('price')?.textContent?.trim()
  if (!price) throw new Error('料金が表示されません')

  // Fill optional customer name and re-confirm booking
  const nameInput = document.getElementById('customerName')
  if (nameInput instanceof HTMLInputElement) nameInput.value = 'ブラウザ テスト'
  await confirmBooking()

  // 2. Receipt shows updated price & one-time cancelToken even while availability refreshes
  await waitFor('#details', price)
  const tokenEl = await waitFor('#receiptToken')
  if ((tokenEl.textContent ?? '').trim().length < 32) {
    throw new Error('キャンセル用トークンが表示されません')
  }
  const backBtn = await waitFor('#modal #back:enabled')
  backBtn.click()

  // 3. Open Admin Ledger tab -> authenticate with Bearer token -> verify booking & cancel
  const bookTab = await waitFor('#bookTab')
  bookTab.click()
  const tokenInput = await waitFor('#adminTokenInput')
  if (tokenInput instanceof HTMLInputElement) tokenInput.value = 'browser-test-admin-token-1234'
  const loginBtn = await waitFor('#adminLoginBtn')
  loginBtn.click()

  await waitFor('#bookings .booked', 'ブラウザ テスト')
  const cancelBtn = await waitFor('#bookings .booked button')
  cancelBtn.click()
  const confirmCancel = await waitFor('#modal[open] #apply:enabled', 'キャンセルを確定')
  confirmCancel.click()
  await waitFor('#bookings .cancelled', '取消済み')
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
