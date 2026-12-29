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

const ledgerTabShown = () => Boolean(document.querySelector('#bookTab')?.getClientRects().length)

async function logIn() {
  window.location.hash = '#admin'
  const input = await waitFor('#adminTokenInput')
  if (!(input instanceof HTMLInputElement)) throw new Error('入力欄ではありません')
  input.value = TOKEN
  await click('#adminLoginBtn')
}

async function run() {
  await waitFor('#slots button:enabled')
  const tabForCustomers = ledgerTabShown()
  await logIn()
  const upcoming = await waitFor('#bookings .entry', '予約 花子')
  const customer = upcoming.querySelector('.customer')?.textContent
  const meta = upcoming.querySelector('.meta')?.textContent
  const cancelDialog = await dialogFor(upcoming, 'キャンセル')

  // Staff can move between the form and the ledger until they log out.
  await click('#formTab')
  await waitFor('#slots button:enabled')
  const tabForStaff = ledgerTabShown()
  if (tabForStaff) await click('#bookTab')
  await click('#adminLogoutBtn')
  await click('#cancelTab')
  await waitFor('#cancelTokenInput')
  return {
    cancelDialog,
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
