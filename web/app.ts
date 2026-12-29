// Browser client talks exclusively to same-origin /api/* routes (zero database secrets in browser).
import { formatDate, formatWeekday } from '../src/shared/format.ts'
import { buildCancelUrl, buildIcsEvent, buildReceiptText } from '../src/shared/ics.ts'
import { hasStarted } from '../src/shared/time.ts'
import type {
  AdminBooking,
  ClinicInfo,
  CreateBookingInput,
  CreatedBooking,
  CustomerField,
  DayAvailability,
  PublishedService,
  Slot,
} from '../src/shared/types.ts'
import {
  isAdminBooking,
  isAvailability,
  isBooking,
  isClinicInfo,
  isCreatedBooking,
  isDate,
  isLedgerPage,
  isNonEmptyText,
  isRecord,
  isSlots,
  missingCustomerMessage,
} from '../src/shared/validation.ts'

const ADMIN_TOKEN_KEY = 'clinic_admin_token'
const LEDGER_PAGE_SIZE = 50
const CUSTOMER_FIELDS: readonly CustomerField[] = ['customerName', 'customerContact']

// Embed mode (?embed=1) hides header/footer for seamless iframe integration on clinic homepages.
if (new URLSearchParams(window.location.search).get('embed') === '1') {
  document.body.classList.add('embed')
}

function $(id: 'modal'): HTMLDialogElement
function $(
  id: 'bookDate' | 'customerName' | 'customerContact' | 'cancelTokenInput' | 'adminTokenInput',
): HTMLInputElement
function $(id: 'notes'): HTMLTextAreaElement
function $(
  id:
    | 'prev'
    | 'next'
    | 'review'
    | 'apply'
    | 'back'
    | 'copyToken'
    | 'copyReceipt'
    | 'downloadIcs'
    | 'reopenReceipt'
    | 'cancelByTokenBtn'
    | 'adminLogoutBtn'
    | 'prevDay'
    | 'todayBtn'
    | 'nextDay'
    | 'prevLedger'
    | 'nextLedger',
): HTMLButtonElement
function $(id: string): HTMLElement
function $(id: string): HTMLElement {
  const el = document.getElementById(id)
  if (!el) throw new Error(`画面の要素が見つかりません。${id}`)
  return el
}

const errorText = (err: unknown) =>
  err instanceof Error ? err.message : '通信を確認してください。'
const dayOfWeek = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay()
const dateText = (iso: string) => formatDate(iso, clinic.locale)
const dateTextWithYear = (iso: string) => formatDate(iso, clinic.locale, { year: true })

function shiftDate(iso: string, deltaDays: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10)
}

function formatMoney(amount: number, locale: string, currency: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      maximumFractionDigits: 0,
    }).format(amount)
  } catch {
    return `${currency} ${amount}`
  }
}

function tag<K extends keyof HTMLElementTagNameMap>(
  type: K,
  text: string | number,
  className = '',
) {
  const el = document.createElement(type)
  el.textContent = String(text)
  el.className = className
  return el
}

function choice(label: string, pressed: boolean, select: () => void) {
  const btn = tag('button', label)
  btn.setAttribute('aria-pressed', String(pressed))
  btn.onclick = select
  return btn
}

function note(message = '', ok = false) {
  $('notice').textContent = message
  $('notice').className = ok ? 'success' : ''
  $('notice').hidden = !message
}

function getAdminToken(): string {
  try {
    return sessionStorage.getItem(ADMIN_TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}

function setAdminToken(token: string) {
  try {
    if (token) sessionStorage.setItem(ADMIN_TOKEN_KEY, token)
    else sessionStorage.removeItem(ADMIN_TOKEN_KEY)
  } catch {
    // Ignore storage restriction in private/embedded contexts
  }
}

class AuthError extends Error {}

function hideIfWorkshopUnauthorized(error: unknown): boolean {
  if (!(error instanceof AuthError) || clinic?.authMode !== 'workshop') return false
  $('bookings').replaceChildren()
  $('count').textContent = ''
  $('bookPage').hidden = true
  $('formPage').hidden = true
  $('cancelPage').hidden = true
  note(error.message)
  return true
}

const UNCERTAIN = '処理結果を確認できませんでした。再操作の前に予約状況を確認してください。'
const BOOKING_UNCERTAIN =
  '通信が途切れ、予約できたか確認できませんでした。もう一度確認しても、二重に予約されることはありません。'

// The outcome is still open: this attempt was refused, or its result never arrived.
// Only a retry with the same key can settle it.
class RetryableError extends Error {}

type ApiOptions = {
  body?: unknown
  admin?: boolean
  idempotencyKey?: string
}

async function api<T>(
  path: string,
  valid: (value: unknown) => value is T,
  options: ApiOptions = {},
): Promise<T> {
  const signal = AbortSignal.timeout(12_000)
  const headers: Record<string, string> = {}
  if (options.admin) {
    const token = getAdminToken()
    if (token) headers.Authorization = `Bearer ${token}`
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    headers['X-Clinic-Request'] = '1'
  }
  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey
  }
  const init: RequestInit =
    options.body !== undefined
      ? { signal, method: 'POST', headers, body: JSON.stringify(options.body) }
      : { signal, headers }

  const res = await fetch(`/api/${path}`, init).catch(() => {
    throw options.body !== undefined
      ? new RetryableError(UNCERTAIN)
      : new Error('通信できませんでした。')
  })
  const data: unknown = await res.json().catch(() => null)
  const serverMessage =
    isRecord(data) && isNonEmptyText(data.error) ? data.error : '通信に失敗しました。'

  if (res.status === 401 || res.status === 403) {
    throw new AuthError(serverMessage)
  }
  if (options.body !== undefined && res.status >= 500) {
    throw new RetryableError(UNCERTAIN)
  }
  if (options.body !== undefined && res.status === 429) {
    throw new RetryableError(serverMessage)
  }
  if (!res.ok) {
    throw new Error(serverMessage)
  }
  if (!valid(data)) {
    throw options.body !== undefined
      ? new RetryableError(UNCERTAIN)
      : new Error('受信したデータを確認できませんでした。')
  }
  return data
}

type HashRoute =
  { tab: 'form' } | { tab: 'cancel'; token?: string } | { tab: 'book'; date?: string }

function parseHashRoute(hash: string): HashRoute {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  const [name, query = ''] = raw.split('?')
  const params = new URLSearchParams(query)
  if (name === 'cancel') {
    const token = params.get('token')?.trim()
    return { tab: 'cancel', ...(token ? { token } : {}) }
  }
  if (name === 'admin') {
    const targetDate = params.get('date')?.trim()
    return { tab: 'book', ...(isDate(targetDate) ? { date: targetDate } : {}) }
  }
  return { tab: 'form' }
}

function replaceHashSilently(nextHash: string) {
  if (window.location.hash === nextHash) return
  try {
    window.history.replaceState(null, '', nextHash)
  } catch {
    // Ignore history restrictions in sandboxed iframes
  }
}

let clinic: ClinicInfo
let service: PublishedService
let availabilityByDate = new Map<string, DayAvailability>()
let date: string | undefined
let slot: Slot | null = null
let page = 0
let ledgerOffset = 0
let requestId = 0
let lastCreatedBooking: CreatedBooking | null = null

function money(amount: number) {
  return formatMoney(amount, clinic.locale, clinic.currency)
}

// `clinic` is still unset when a tab is pressed before the first load finishes.
const canOpenLedger = () => clinic?.adminAuthRequired === false || Boolean(getAdminToken())

function setActiveTab(active: 'form' | 'cancel' | 'book') {
  $('formPage').hidden = active !== 'form'
  $('cancelPage').hidden = active !== 'cancel'
  $('bookPage').hidden = active !== 'book'
  $('formTab').setAttribute('aria-pressed', String(active === 'form'))
  $('cancelTab').setAttribute('aria-pressed', String(active === 'cancel'))
  $('bookTab').setAttribute('aria-pressed', String(active === 'book'))
  // Customers never see the staff entrance: staff open /#admin to log in.
  $('bookTab').hidden = active !== 'book' && !canOpenLedger()
}

function pageStartForDate(targetDate: string | undefined): number {
  if (!targetDate) return 0
  const idx = clinic.days.findIndex((d) => d.date === targetDate)
  return idx < 0 ? 0 : Math.floor(idx / 7) * 7
}

function updateLastReceiptBanner(booking: CreatedBooking | null) {
  lastCreatedBooking = booking
  if (!booking) {
    $('lastReceiptBar').hidden = true
    $('lastReceiptText').textContent = ''
    return
  }
  $('lastReceiptText').textContent =
    `直前の予約控え: #${booking.code}（${dateText(booking.date)} ${booking.time} 〜 ${booking.end}）`
  $('lastReceiptBar').hidden = false
}

function summary() {
  $('chosenService').textContent = service.name
  $('chosenDate').textContent = date ? dateText(date) : '未選択'
  $('chosenTime').textContent = slot ? `${slot.time} 〜 ${slot.end}` : '未選択'
  $('price').textContent = money(service.price)
  $('review').disabled = !slot
}

function renderServices() {
  $('services').replaceChildren(
    ...clinic.services.map((s) => {
      const btn = choice('', s === service, () => {
        if (service === s) return
        service = s
        renderServices()
        $('services')
          .querySelector<HTMLButtonElement>('[aria-pressed=true]')
          ?.focus({ preventScroll: true })
        void refreshAvailability(false)
      })
      btn.append(tag('b', s.name), tag('span', `${s.minutes}分  /  ${money(s.price)}`))
      return btn
    }),
  )
}

function renderDates() {
  const days = clinic.days.slice(page, page + 7)
  const first = days[0]?.date
  const last = days.at(-1)?.date
  if (!first || !last) throw new Error('予約日を取得できませんでした。')
  const month = (d: string) => `${Number(d.slice(5, 7))}月`
  const yearMonth = (d: string) => `${d.slice(0, 4)}年${month(d)}`
  $('month').textContent =
    yearMonth(first) +
    (month(first) === month(last)
      ? ''
      : ` 〜 ${first.slice(0, 4) === last.slice(0, 4) ? month(last) : yearMonth(last)}`)
  $('prev').disabled = page === 0
  $('next').disabled = page + 7 >= clinic.days.length
  $('dates').replaceChildren(
    ...days.map((day) => {
      const avail = availabilityByDate.get(day.date)
      const full = day.open && avail !== undefined && avail.availableCount === 0
      const btn = choice('', day.date === date, () => {
        date = day.date
        renderDates()
        $('dates')
          .querySelector<HTMLButtonElement>('[aria-pressed=true]')
          ?.focus({ preventScroll: true })
        void showTimes()
      })
      btn.disabled = !day.open
      btn.className = ['sun', '', '', '', '', '', 'sat'][dayOfWeek(day.date)] ?? ''
      const caption = !day.open ? '休' : full ? '満' : day.date === clinic.today ? '今日' : ' '
      btn.append(
        tag('span', formatWeekday(day.date, clinic.locale)),
        tag('b', Number(day.date.slice(8))),
        tag('span', caption.trim() || '\u00a0'),
      )
      btn.setAttribute('aria-label', dateText(day.date) + caption)
      return btn
    }),
  )
}

function moveWeek(delta: number) {
  const maxPage = Math.max(0, Math.floor((clinic.days.length - 1) / 7) * 7)
  page = Math.min(maxPage, Math.max(0, page + delta))
  const visible = clinic.days.slice(page, page + 7)
  const firstAvailable = visible.find(
    (d) => d.open && (availabilityByDate.get(d.date)?.availableCount ?? 1) > 0,
  )
  date = (firstAvailable ?? visible.find((d) => d.open))?.date
  renderDates()
  void showTimes()
}
$('prev').onclick = () => moveWeek(-7)
$('next').onclick = () => moveWeek(7)

async function showTimes() {
  const id = ++requestId
  slot = null
  summary()
  $('slots').replaceChildren()
  if (!date) {
    $('slotMessage').textContent = 'この期間に選択できる枠はありません。'
    return
  }
  $('slotMessage').textContent = '空き状況を確認中…'
  try {
    const times = await api(
      `slots?${new URLSearchParams({ date, serviceId: service.id })}`,
      isSlots,
    )
    if (id !== requestId) return
    $('slots').replaceChildren(
      ...times.map((t) => {
        const btn = choice(t.time, false, () => {
          slot = t
          for (const item of $('slots').children) {
            item.setAttribute('aria-pressed', String(item === btn))
          }
          summary()
        })
        btn.disabled = !t.available
        return btn
      }),
    )
    $('slotMessage').textContent = times.some((t) => t.available)
      ? '取り消し線のある時間は選べません。'
      : 'この日の空き枠はありません。別の日をお選びください。'
  } catch (e) {
    if (id !== requestId || hideIfWorkshopUnauthorized(e)) return
    $('slotMessage').textContent = `${errorText(e)} 画面を更新してください。`
  }
}

async function refreshAvailability(autoSelectFirstAvailable: boolean) {
  const id = ++requestId
  slot = null
  summary()
  $('slots').replaceChildren()
  $('slotMessage').textContent = '空き状況を確認中…'
  try {
    const days = await api(
      `availability?${new URLSearchParams({ serviceId: service.id })}`,
      isAvailability,
    )
    if (id !== requestId) return
    availabilityByDate = new Map(days.map((d) => [d.date, d]))
    const currentAvail = date ? availabilityByDate.get(date) : undefined
    if (autoSelectFirstAvailable || !currentAvail || !currentAvail.open) {
      const firstWithSlots = days.find((d) => d.open && d.availableCount > 0)
      date = firstWithSlots?.date ?? days.find((d) => d.open)?.date
      page = pageStartForDate(date)
    }
    renderDates()
    summary()
    if (!date) {
      $('slotMessage').textContent = 'この期間に選択できる枠はありません。'
      return
    }
    await showTimes()
  } catch (e) {
    if (id !== requestId || hideIfWorkshopUnauthorized(e)) return
    $('slotMessage').textContent = `${errorText(e)} 画面を更新してください。`
  }
}

async function loadClinicInfo(): Promise<ClinicInfo> {
  const info = await api('clinic', isClinicInfo)
  clinic = info
  $('name').textContent = clinic.name
  $('tzLabel').textContent = clinic.timezone
  if (clinic.seat) {
    $('seat').textContent = clinic.seat
    $('seat').hidden = false
  } else {
    $('seat').hidden = true
  }
  for (const field of CUSTOMER_FIELDS) {
    const required = clinic.requiredCustomerFields.includes(field)
    $(field).required = required
    $(`${field}Mark`).textContent = required ? '必須' : '任意'
  }
  document.title = `${clinic.name} | オンライン予約`
  const chosen = clinic.services.find((s) => s.id === service?.id) ?? clinic.services[0]
  if (!chosen) throw new Error('施術メニューがありません。')
  service = chosen
  return info
}

async function showForm(reset = false) {
  note()
  replaceHashSilently('#book')
  const id = ++requestId
  slot = null
  $('review').disabled = true
  $('formPage').hidden = true
  try {
    await loadClinicInfo()
    if (id !== requestId) return
    if (reset || !clinic.days.some((d) => d.date === date && d.open)) {
      date = clinic.days.find((d) => d.open)?.date
      reset = true
    }
    page = pageStartForDate(date)
    setActiveTab('form')
    renderServices()
    renderDates()
    await refreshAvailability(reset)
  } catch (e) {
    if (id !== requestId || hideIfWorkshopUnauthorized(e)) return
    note(`読み込めませんでした。ページを更新してください。 ${errorText(e)}`)
  }
}

function showCancelTab(prefillToken?: string) {
  note()
  setActiveTab('cancel')
  $('cancelResult').textContent = ''
  if (prefillToken) {
    $('cancelTokenInput').value = prefillToken
  }
  // Always strip any sensitive cancelToken from the address bar fragment.
  replaceHashSilently('#cancel')
}

$('cancelByTokenBtn').onclick = async () => {
  const token = $('cancelTokenInput').value.trim()
  if (!token) {
    $('cancelResult').textContent = 'キャンセル用トークンを入力してください。'
    return
  }
  $('cancelByTokenBtn').disabled = true
  $('cancelResult').textContent = 'キャンセル処理中…'
  try {
    const cancelled = await api('bookings/cancel', isBooking, { body: { cancelToken: token } })
    $('cancelTokenInput').value = ''
    if (lastCreatedBooking?.id === cancelled.id) updateLastReceiptBanner(null)
    $('cancelResult').textContent =
      `${dateText(cancelled.date)} ${cancelled.time} 〜 ${cancelled.end}（#${cancelled.code}）の予約をキャンセルしました。`
    note('予約をキャンセルしました。', true)
  } catch (e) {
    $('cancelResult').textContent = errorText(e)
  } finally {
    $('cancelByTokenBtn').disabled = false
  }
}

function renderLedgerAuthGate(errorMessage = '') {
  $('adminAuthBox').hidden = false
  $('ledgerContent').hidden = true
  $('adminAuthError').textContent = errorMessage
}

async function showLedger(forDate: string, message = '', offset = 0) {
  if (!clinic || !forDate) return
  const id = ++requestId
  ledgerOffset = offset
  note(message, Boolean(message))
  setActiveTab('book')
  replaceHashSilently(`#admin?date=${forDate}`)
  $('bookDate').value = forDate

  if (clinic.adminAuthRequired && !getAdminToken()) {
    renderLedgerAuthGate()
    return
  }

  $('adminAuthBox').hidden = true
  $('ledgerContent').hidden = false
  $('adminLogoutBtn').hidden = !clinic.adminAuthRequired
  $('bookings').replaceChildren()
  $('ledgerPager').hidden = true
  $('count').textContent = '確認中…'

  try {
    const params = new URLSearchParams({
      date: forDate,
      limit: String(LEDGER_PAGE_SIZE),
      offset: String(offset),
    })
    const pageData = await api(`admin/bookings?${params}`, isLedgerPage, { admin: true })
    if (id !== requestId) return
    if (pageData.bookings.some((b) => b.date !== forDate)) {
      throw new Error('指定した日の台帳を確認できませんでした。')
    }
    const activeCount = pageData.bookings.filter((b) => b.status === 'booked').length
    $('count').textContent =
      pageData.total > pageData.bookings.length
        ? `全 ${pageData.total}件（このページで予約中 ${activeCount}件）`
        : `予約中 ${activeCount}件 / 全 ${pageData.total}件`
    if (!pageData.bookings.length) {
      $('bookings').append(tag('p', 'この日の予約はありません。', 'empty'))
    }
    for (const b of pageData.bookings) {
      const active = b.status === 'booked'
      const row = tag('div', '', `entry ${b.status}`)
      row.append(
        tag('b', `${b.time} – ${b.end}`),
        b.customerName
          ? tag('strong', b.customerName, 'customer')
          : tag('span', 'お名前なし', 'customer unnamed'),
        tag('span', b.serviceName),
        tag('small', active ? '予約済み' : '取消済み'),
      )
      if (active && !hasStarted(b, clinic.timezone)) {
        const cancel = tag('button', 'キャンセル')
        cancel.onclick = () => cancelAdminBooking(b)
        row.append(cancel)
      } else if (hasCustomerData(b)) {
        const erase = tag('button', '個人情報を削除')
        erase.onclick = () => eraseCustomerData(b)
        row.append(erase)
      }
      const metaParts = [
        `予約番号 #${b.code}`,
        b.blockedUntil && `準備時間 ${b.blockedUntil} まで`,
        b.customerContact,
        b.notes,
      ].filter(Boolean)
      row.append(tag('div', metaParts.join('  /  '), 'meta'))
      $('bookings').append(row)
    }
    if (pageData.total > LEDGER_PAGE_SIZE || offset > 0) {
      $('ledgerPager').hidden = false
      $('prevLedger').disabled = offset === 0
      $('nextLedger').disabled = !pageData.hasMore
      const startNum = pageData.total === 0 ? 0 : offset + 1
      const endNum = offset + pageData.bookings.length
      $('ledgerPageInfo').textContent = `${startNum}〜${endNum} / ${pageData.total}件`
    }
  } catch (e) {
    if (id !== requestId || hideIfWorkshopUnauthorized(e)) return
    if (e instanceof AuthError && clinic.adminAuthRequired) {
      setAdminToken('')
      renderLedgerAuthGate(errorText(e))
      return
    }
    $('count').textContent = ''
    note(message ? `${message} ${errorText(e)}` : errorText(e))
  }
}

$('adminLoginForm').onsubmit = (e) => {
  e.preventDefault()
  const token = $('adminTokenInput').value.trim()
  if (!token) {
    $('adminAuthError').textContent = '管理者トークンを入力してください。'
    return
  }
  setAdminToken(token)
  $('adminTokenInput').value = ''
  $('adminAuthError').textContent = ''
  void showLedger($('bookDate').value || date || clinic.today)
}

$('adminLogoutBtn').onclick = () => {
  setAdminToken('')
  renderLedgerAuthGate()
}

function currentLedgerDate(): string {
  const val = $('bookDate').value
  return isDate(val) ? val : clinic.today
}

$('formTab').onclick = () => void showForm()
$('cancelTab').onclick = () => showCancelTab()
$('bookTab').onclick = () => (clinic ? void showLedger(date || clinic.today) : void showForm(true))
$('reload').onclick = () => void showLedger(currentLedgerDate(), '', 0)
$('bookDate').onchange = () => void showLedger(currentLedgerDate(), '', 0)
$('prevDay').onclick = () => void showLedger(shiftDate(currentLedgerDate(), -1), '', 0)
$('todayBtn').onclick = () => void showLedger(clinic.today, '', 0)
$('nextDay').onclick = () => void showLedger(shiftDate(currentLedgerDate(), 1), '', 0)
$('prevLedger').onclick = () =>
  void showLedger(currentLedgerDate(), '', Math.max(0, ledgerOffset - LEDGER_PAGE_SIZE))
$('nextLedger').onclick = () =>
  void showLedger(currentLedgerDate(), '', ledgerOffset + LEDGER_PAGE_SIZE)

const modal = $('modal')
const buttons = [$('apply'), $('back')]
let dialogId = 0

// Keep each request's key until its outcome is known, so confirming the same details again
// is a retry instead of a second booking that conflicts with the first.
const pendingKeys = new Map<string, string>()

function retryKeyFor(requestBody: string): string {
  const key = pendingKeys.get(requestBody) ?? crypto.randomUUID()
  pendingKeys.set(requestBody, key)
  return key
}

const hasCustomerData = (b: AdminBooking) => Boolean(b.customerName || b.customerContact || b.notes)

const ADMIN_CHANGES = {
  cancel: {
    path: 'admin/bookings/cancel',
    title: '予約をキャンセルしますか',
    confirm: 'キャンセルを確定',
    done: '予約をキャンセルしました。',
    isDone: (b: AdminBooking) => b.status === 'cancelled',
  },
  erase: {
    path: 'admin/bookings/erase-customer',
    title: '個人情報を削除しますか',
    confirm: '削除を確定',
    done: '予約の個人情報を削除しました。',
    isDone: (b: AdminBooking) => !hasCustomerData(b),
  },
}

function confirmAction(
  details: string,
  action: CreateBookingInput | AdminBooking,
  change: keyof typeof ADMIN_CHANGES = 'cancel',
) {
  const id = ++dialogId
  ++requestId
  const isAdminChange = 'id' in action
  const adminChange = ADMIN_CHANGES[change]
  const requestBody = JSON.stringify(action)
  const idempotencyKey = isAdminChange ? undefined : retryKeyFor(requestBody)
  buttons.forEach((b) => {
    b.disabled = false
  })
  $('receiptTokenBox').hidden = true
  $('receiptToken').textContent = ''
  $('modalTitle').textContent = isAdminChange ? adminChange.title : 'ご予約内容の確認'
  $('details').textContent = details
  $('error').textContent = ''
  $('back').textContent = '戻る'
  $('back').onclick = () => modal.close()
  $('apply').textContent = isAdminChange ? adminChange.confirm : '予約を確定'
  $('apply').classList.toggle('danger', isAdminChange)
  $('apply').onclick = async () => {
    if (id !== dialogId || $('apply').disabled) return
    buttons.forEach((b) => {
      b.disabled = true
    })
    $('error').textContent = ''
    try {
      if (isAdminChange) {
        const b = await api(adminChange.path, isAdminBooking, {
          body: { id: action.id },
          admin: true,
        })
        if (id !== dialogId) return
        if (!adminChange.isDone(b) || b.id !== action.id) throw new Error(UNCERTAIN)
        if (b.status === 'cancelled' && lastCreatedBooking?.id === b.id) {
          updateLastReceiptBanner(null)
        }
        modal.close()
        void showLedger(b.date, `${b.time} の${adminChange.done}`, ledgerOffset)
      } else {
        const b = await api('bookings', isCreatedBooking, {
          body: action,
          idempotencyKey,
        })
        if (id !== dialogId) return
        if (
          b.status !== 'booked' ||
          b.date !== action.date ||
          b.time !== action.time ||
          b.serviceId !== action.serviceId
        ) {
          throw new Error(UNCERTAIN)
        }
        pendingKeys.delete(requestBody)
        note()
        updateLastReceiptBanner(b)
        showReceipt(b)
        void refreshAvailability(false)
      }
    } catch (e) {
      if (id !== dialogId) return
      if (!isAdminChange && e instanceof RetryableError) {
        $('error').textContent = e.message === UNCERTAIN ? BOOKING_UNCERTAIN : e.message
        $('apply').textContent = 'もう一度確認する'
        note(
          '予約できたか確認できていません。同じ内容でもう一度「予約内容を確認」へ進むと、二重に予約せずに結果を確認できます。',
        )
        return
      }
      pendingKeys.delete(requestBody)
      $('error').textContent = errorText(e)
      $('apply').onclick = () => modal.close()
      $('apply').textContent = '閉じる'
      if (hideIfWorkshopUnauthorized(e)) return
      if (isAdminChange) void showLedger(action.date, '', ledgerOffset)
      else void showForm()
    } finally {
      if (id === dialogId) {
        buttons.forEach((b) => {
          b.disabled = false
        })
      }
    }
  }
  modal.showModal()
}

modal.oncancel = (e) => {
  if ($('apply').disabled) e.preventDefault()
}

function showReceipt(b: CreatedBooking, openModal = false) {
  const formattedPrice = money(b.price)
  const formattedDate = dateTextWithYear(b.date)
  const cancelUrl = b.cancelToken
    ? buildCancelUrl(window.location.origin, b.cancelToken)
    : undefined
  const receiptInput = {
    clinicName: clinic.name,
    timezone: clinic.timezone,
    booking: b,
    formattedPrice,
    formattedDate,
    cancelUrl,
  }

  $('error').textContent = ''
  $('modalTitle').textContent = 'ご予約が完了しました'
  $('details').textContent = [
    `予約番号　#${b.code}`,
    `${b.serviceName}　${formattedPrice}`,
    dateText(b.date),
    `${b.time} 〜 ${b.end}`,
  ].join('\n')
  $('receiptTokenBox').hidden = false
  if (b.cancelToken) {
    $('receiptToken').textContent = b.cancelToken
    $('copyToken').hidden = false
    $('copyToken').textContent = 'コピー'
    $('copyToken').onclick = async () => {
      try {
        await navigator.clipboard.writeText(b.cancelToken ?? '')
        $('copyToken').textContent = 'コピー済み'
      } catch {
        $('copyToken').textContent = '選択してコピー'
      }
    }
  } else {
    $('receiptToken').textContent = '（初回作成時のみ表示）'
    $('copyToken').hidden = true
  }

  $('copyReceipt').textContent = '控えをコピー'
  $('copyReceipt').onclick = async () => {
    try {
      await navigator.clipboard.writeText(buildReceiptText(receiptInput))
      $('copyReceipt').textContent = '控えをコピー済み'
    } catch {
      $('copyReceipt').textContent = 'コピーできませんでした'
    }
  }

  $('downloadIcs').onclick = () => {
    const ics = buildIcsEvent(receiptInput)
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `booking-${b.code}.ics`
    a.click()
    URL.revokeObjectURL(url)
  }

  $('back').textContent = '閉じる'
  $('back').onclick = () => modal.close()
  const ledgerIsOpen = canOpenLedger()
  $('apply').textContent = ledgerIsOpen ? '管理台帳で確認' : 'キャンセル画面へ'
  $('apply').classList.remove('danger')
  $('apply').onclick = () => {
    modal.close()
    if (ledgerIsOpen) {
      void showLedger(b.date)
    } else {
      showCancelTab(b.cancelToken)
    }
    window.scrollTo(0, 0)
  }
  if (openModal && !modal.open) modal.showModal()
}

$('reopenReceipt').onclick = () => {
  if (lastCreatedBooking) showReceipt(lastCreatedBooking, true)
}

$('review').onclick = () => {
  if (!slot || !date) return
  const missing = clinic.requiredCustomerFields.filter((field) => !$(field).value.trim())
  $('customerError').textContent = missing.length > 0 ? missingCustomerMessage(missing) : ''
  if (missing[0]) {
    $(missing[0]).focus()
    return
  }
  const customerName = $('customerName').value.trim()
  const customerContact = $('customerContact').value.trim()
  const notes = $('notes').value.trim()
  const lines = [
    `${service.name}　${money(service.price)}`,
    dateText(date),
    `${slot.time} 〜 ${slot.end}`,
  ]
  if (customerName) lines.push(`お名前　${customerName}`)
  if (customerContact) lines.push(`ご連絡先　${customerContact}`)
  if (notes) lines.push(`メモ　${notes}`)
  const payload: CreateBookingInput = {
    date,
    serviceId: service.id,
    time: slot.time,
    quote: service.quote,
    ...(customerName ? { customerName } : {}),
    ...(customerContact ? { customerContact } : {}),
    ...(notes ? { notes } : {}),
  }
  confirmAction(lines.join('\n'), payload)
}

const ledgerDetails = (b: AdminBooking) =>
  [
    b.customerName && `お名前　${b.customerName}`,
    `${b.serviceName}　#${b.code}`,
    `${dateTextWithYear(b.date)} ${b.time} 〜 ${b.end}`,
  ]
    .filter(Boolean)
    .join('\n')

function cancelAdminBooking(b: AdminBooking) {
  confirmAction(ledgerDetails(b), b)
}

function eraseCustomerData(b: AdminBooking) {
  confirmAction(
    `${ledgerDetails(b)}\nお名前・ご連絡先・メモを台帳から削除します。元に戻せません。`,
    b,
    'erase',
  )
}

async function applyRoute(route: HashRoute) {
  if (!clinic) {
    try {
      await loadClinicInfo()
    } catch (e) {
      if (hideIfWorkshopUnauthorized(e)) return
      note(`読み込めませんでした。ページを更新してください。 ${errorText(e)}`)
      return
    }
  }
  if (route.tab === 'cancel') {
    showCancelTab(route.token)
    return
  }
  if (route.tab === 'book') {
    void showLedger(route.date ?? clinic.today)
    return
  }
  await showForm(true)
}

window.addEventListener('hashchange', () => {
  void applyRoute(parseHashRoute(window.location.hash))
})

void applyRoute(parseHashRoute(window.location.hash))
