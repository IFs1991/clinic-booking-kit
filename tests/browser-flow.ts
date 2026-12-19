// ローカルの自動テスト専用。通常の体験版には読み込まれない。
export {}

async function waitFor(selector: string, text = '') {
  const start = Date.now()
  while (Date.now() - start < 8000) {
    const el = document.querySelector(selector)
    if (el instanceof HTMLElement && el.getClientRects().length && el.innerText.includes(text)) return el
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('画面が更新されませんでした ' + selector + ' ' + text + ' ' +
    document.getElementById('error')?.textContent)
}

async function confirmBooking() {
  const slot = await waitFor('#slots button:enabled')
  slot.click()
  const review = await waitFor('#review:enabled')
  review.click()
  const apply = await waitFor('#modal[open] #apply:enabled', 'デモ予約を確定')
  apply.click()
}

async function run() {
  // サーバーが初回確定の直前に料金を変更する。
  await confirmBooking()
  await waitFor('#error', 'メニューが変更')
  const close = await waitFor('#modal #apply:enabled', '閉じる')
  close.click()
  await waitFor('#slots button:enabled')
  const price = document.getElementById('price')?.innerText
  if (!price) throw new Error('料金が表示されません')
  await confirmBooking()
  // 空き枠の再取得を保留していても、完了画面から台帳を開ける。
  await waitFor('#details', price)
  await waitFor('#modal #back:enabled')
  const ledger = await waitFor('#modal #apply:enabled', '台帳で確認')
  ledger.click()
  const cancel = await waitFor('#bookings .booked button')
  cancel.click()
  const apply = await waitFor('#modal[open] #apply:enabled', 'キャンセルを確定')
  apply.click()
  await waitFor('#bookings .cancelled', '取消済み')
  await waitFor('#count', '予約 0件')
}

try {
  await run()
  document.title = 'PASS'
} catch (error) {
  document.title = error instanceof Error ? error.message : 'FAIL'
} finally {
  await fetch('/test/done', {method:'POST'})
}
