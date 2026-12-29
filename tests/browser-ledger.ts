// Admin ledger checks injected only during `npm run test:browser`.
export {}

const TOKEN = 'browser-test-admin-token-1234'

async function waitFor(selector: string, text = ''): Promise<HTMLElement> {
  const visible = () =>
    [...document.querySelectorAll<HTMLElement>(selector)].find(
      (el) => el.getClientRects().length && (el.textContent ?? '').includes(text),
    )
  // The page clock is fixed, so count attempts instead of reading the time.
  for (let i = 0; i < 320; i++) {
    const el = visible()
    if (el) return el
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`画面が更新されませんでした ${selector} ${text}`)
}

async function click(selector: string, text = '') {
  const el = await waitFor(selector, text)
  el.click()
}

async function dialogFor(row: HTMLElement, button: string) {
  const target = [...row.querySelectorAll('button')].find((b) => b.textContent === button)
  if (!target) return `「${button}」がありません`
  target.click()
  const details = (await waitFor('#modal[open] #details')).textContent
  await click('#modal #back:enabled')
  return details
}

const buttonsIn = (row: HTMLElement) =>
  [...row.querySelectorAll('button')].map((b) => b.textContent)

const ledgerTabShown = () => Boolean(document.querySelector('#bookTab')?.getClientRects().length)

async function logIn() {
  window.location.hash = '#admin'
  const input = await waitFor('#adminTokenInput')
  if (!(input instanceof HTMLInputElement)) throw new Error('入力欄ではありません')
  input.value = TOKEN
  // Scripts cannot press a real Enter key. Submitting the form is what Enter does.
  const enterLogsIn = Boolean(input.form)
  if (input.form) input.form.requestSubmit()
  else await click('#adminLoginBtn')
  return enterLogsIn
}

async function run() {
  await waitFor('#slots button:enabled')
  const tabForCustomers = ledgerTabShown()
  const enterLogsIn = await logIn()
  const upcoming = await waitFor('#bookings .entry', '予約 花子')
  const customer = upcoming.querySelector('.customer')?.textContent
  const meta = upcoming.querySelector('.meta')?.textContent
  const cancelDialog = await dialogFor(upcoming, 'キャンセル')
  const started = await waitFor('#bookings .entry', '予約 太郎')
  const buttons = { upcoming: buttonsIn(upcoming), started: buttonsIn(started) }

  // The server must agree with the button, so carry it out as well.
  const eraseDialog = await dialogFor(started, '個人情報を削除')
  if (buttons.started.includes('個人情報を削除')) {
    const erase = started.querySelector('button')
    erase?.click()
    await click('#modal[open] #apply:enabled', '削除を確定')
    await waitFor('#bookings .booked .customer', 'お名前なし')
  }

  // Staff can move between the form and the ledger until they log out.
  await click('#formTab')
  await waitFor('#slots button:enabled')
  const tabForStaff = ledgerTabShown()
  if (tabForStaff) await click('#bookTab')
  await click('#adminLogoutBtn')
  await click('#cancelTab')
  await waitFor('#cancelTokenInput')
  return {
    enterLogsIn,
    cancelDialog,
    eraseDialog,
    buttons,
    customer,
    meta,
    tabForCustomers,
    tabForStaff,
    tabAfterLogout: ledgerTabShown(),
  }
}

const result = await run().catch((error: unknown) => String(error))
await fetch('/test/result', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(result),
})
