// ブラウザは同一オリジンの /api/ だけを呼び出す。DBの鍵は受け取らない。
export {};

type Service = { id: string; name: string; minutes: number; price: number; quote: string };
type Clinic = {
  name: string;
  today: string;
  seat: string;
  expiresAt: string;
  days: { date: string; open: boolean }[];
  services: Service[];
};
type Slot = { time: string; end: string; available: boolean };
type Booking = {
  id: string; code: string; date: string; time: string; end: string;
  serviceId: string; serviceName: string; price: number; status: 'booked' | 'cancelled';
};
type NewBooking = { date: string; serviceId: string; time: string; quote: string };
type Payload = NewBooking | { id: string };

// APIの戻り値を表示や次の操作に使う前に、画面で必要な項目を確認する。
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const price = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const clock = (v: unknown): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
function isDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || v.startsWith('0000')) return false;
  const day = new Date(v + 'T00:00:00Z');
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0,10) === v;
}
function isService(v: unknown): v is Service {
  return record(v) && text(v.id) && text(v.name) && text(v.quote) && price(v.price) &&
    typeof v.minutes === 'number' && Number.isInteger(v.minutes) && v.minutes > 0;
}
function isClinic(v: unknown): v is Clinic {
  return record(v) && text(v.name) && text(v.seat) && isDate(v.today) &&
    text(v.expiresAt) && Number.isFinite(Date.parse(v.expiresAt)) &&
    Array.isArray(v.days) && v.days.length > 0 &&
    v.days.every((d: unknown) => record(d) && isDate(d.date) && typeof d.open === 'boolean') &&
    Array.isArray(v.services) && v.services.length > 0 && v.services.every(isService);
}
function isSlots(v: unknown): v is Slot[] {
  return Array.isArray(v) && v.every((s: unknown) => record(s) && clock(s.time) && clock(s.end) &&
    s.time < s.end && typeof s.available === 'boolean');
}
function isBooking(v: unknown): v is Booking {
  return record(v) && text(v.id) && text(v.code) && isDate(v.date) && clock(v.time) &&
    clock(v.end) && v.time < v.end && text(v.serviceId) && text(v.serviceName) &&
    price(v.price) && (v.status === 'booked' || v.status === 'cancelled');
}
function isLedger(v: unknown): v is Booking[] {
  return Array.isArray(v) && v.every(isBooking);
}

// 利用する要素の種類を明示して、入力値やボタン状態の取り違えを防ぐ。
function $(id: 'modal'): HTMLDialogElement;
function $(id: 'bookDate'): HTMLInputElement;
function $(id: 'prev' | 'next' | 'review' | 'apply' | 'back'): HTMLButtonElement;
function $(id: string): HTMLElement;
function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error('画面の要素が見つかりません。' + id);
  return el;
}
const errorText = (err: unknown) => err instanceof Error ? err.message : '通信を確認してください。';
const dayOfWeek = (date: string) => new Date(date + 'T00:00:00Z').getUTCDay();
const week = (date: string) => '日月火水木金土'.charAt(dayOfWeek(date));
const dateText = (date: string) => Number(date.slice(5,7)) + '月' + Number(date.slice(8)) + '日（' + week(date) + '）';
const yen = (n: number) => '¥' + n.toLocaleString('ja-JP');

function tag<K extends keyof HTMLElementTagNameMap>(type: K, text: string | number, className = '') {
  const el = document.createElement(type);
  el.textContent = String(text);
  el.className = className;
  return el;
}
function choice(label: string, pressed: boolean, select: () => void) {
  const btn = tag('button', label);
  btn.setAttribute('aria-pressed', String(pressed));
  btn.onclick = select;
  return btn;
}
function note(message = '', ok = false) {
  $('notice').textContent = message;
  $('notice').className = ok ? 'success' : '';
  $('notice').hidden = !message;
}
class AuthError extends Error {}
// 認証エラーも古いリクエストなら無視するため、通信処理から画面を変更しない。
function hideIfUnauthorized(error: unknown) {
  if (!(error instanceof AuthError)) return false;
  $('bookings').replaceChildren();
  $('count').textContent = '';
  $('bookPage').hidden = true;
  $('formPage').hidden = true;
  note(error.message);
  return true;
}
const uncertain = '処理結果を確認できませんでした。再操作の前に予約台帳を確認してください。';
async function api<T>(path: string, valid: (value: unknown) => value is T, body?: Payload): Promise<T> {
  const signal = AbortSignal.timeout(12_000);
  const res = await fetch('/api/' + path, body ? {
    signal, method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Clinic-Demo': '1' },
    body: JSON.stringify(body)
  } : {signal}).catch(() => {
    throw new Error(body ? uncertain : '通信できませんでした。');
  });
  if (res.status === 401 || res.status === 403) {
    throw new AuthError('認証や有効期限を確認して、画面を開き直してください。');
  }
  if (body && res.status >= 500) throw new Error(uncertain);
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(record(data) && text(data.error) ? data.error : '通信に失敗しました。');
  }
  if (!valid(data)) throw new Error(body ? uncertain : '受信したデータを確認できませんでした。');
  return data;
}

let clinic: Clinic;
let service: Service;
let date: string | undefined;
let slot: Slot | null = null;
let page = 0;
let requestId = 0;

function summary() {
  $('chosenService').textContent = service.name;
  $('chosenDate').textContent = date ? dateText(date) : '未選択';
  $('chosenTime').textContent = slot ? slot.time + ' 〜 ' + slot.end : '未選択';
  $('price').textContent = yen(service.price);
  $('review').disabled = !slot;
}
function renderServices() {
  $('services').replaceChildren(...clinic.services.map(s => {
    const btn = choice('', s === service, () => {
      if (service === s) return;
      service = s;
      showTimes();
      renderServices();
      $('services').querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus({preventScroll:true});
    });
    btn.append(tag('b', s.name), tag('span', s.minutes + '分  /  ' + yen(s.price)));
    return btn;
  }));
}

function renderDates() {
  const days = clinic.days.slice(page, page + 7);
  const first = days[0]?.date, last = days.at(-1)?.date;
  if (!first || !last) throw new Error('予約日を取得できませんでした。');
  const month = (d: string) => Number(d.slice(5, 7)) + '月';
  const yearMonth = (d: string) => d.slice(0, 4) + '年' + month(d);
  $('month').textContent = yearMonth(first) + (month(first) === month(last) ? ''
    : ' 〜 ' + (first.slice(0,4) === last.slice(0,4) ? month(last) : yearMonth(last)));
  $('prev').disabled = page === 0;
  $('next').disabled = page + 7 >= clinic.days.length;
  $('dates').replaceChildren(...days.map(day => {
    const btn = choice('', day.date === date, () => {
      date = day.date;
      renderDates();
      $('dates').querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus({preventScroll:true});
      showTimes();
    });
    btn.disabled = !day.open;
    btn.className = ['sun','','','','','','sat'][dayOfWeek(day.date)] ?? '';
    const caption = !day.open ? '休' : day.date === clinic.today ? '今日' : ' ';
    btn.append(tag('span', week(day.date)), tag('b', Number(day.date.slice(8))), tag('span', caption.trim() || ' '));
    btn.setAttribute('aria-label', dateText(day.date) + caption);
    return btn;
  }));
}
function moveWeek(index: number) {
  page = index;
  date = clinic.days.slice(page, page + 7).find(d => d.open)?.date;
  renderDates();
  showTimes();
}
$('prev').onclick = () => moveWeek(0);
$('next').onclick = () => moveWeek(7);

async function showTimes(autoAdvance = false) {
  const id = ++requestId;
  slot = null;
  summary();
  $('slots').replaceChildren();
  $('slotMessage').textContent = '空き状況を確認中…';
  try {
    // 初回だけ、既に受付が終わった日や全枠が埋まった日をスキップ。
    const candidates = autoAdvance ? clinic.days.filter(d => d.open).map(d => d.date) : (date ? [date] : []);
    for (const candidate of candidates) {
      const times = await api('slots?' + new URLSearchParams({ date: candidate, serviceId: service.id }), isSlots);
      if (id !== requestId) return;
      if (autoAdvance && !times.some(t => t.available)) continue;
      date = candidate;
      if (autoAdvance) {
        page = clinic.days.findIndex(d => d.date === date) < 7 ? 0 : 7;
        renderDates();
        summary();
      }
      $('slots').replaceChildren(...times.map(t => {
        const btn = choice(t.time, false, () => {
          slot = t;
          for (const item of $('slots').children) item.setAttribute('aria-pressed', String(item === btn));
          summary();
        });
        btn.disabled = !t.available;
        return btn;
      }));
      $('slotMessage').textContent = times.some(t => t.available)
        ? '取り消し線のある時間は選べません。'
        : 'この日の空き枠はありません。別の日をお選びください。';
      return;
    }
    $('slotMessage').textContent = 'この期間に選択できる枠はありません。';
  } catch (e) {
    if (id !== requestId || hideIfUnauthorized(e)) return;
    $('slotMessage').textContent = errorText(e) + ' 画面を更新してください。';
  }
}

async function showForm(reset = false) {
  note();
  const id = ++requestId;
  // 料金や施術時間が変わった場合も、更新前の選択をそのまま再送できないようにする。
  slot = null;
  $('review').disabled = true;
  $('formPage').hidden = true;
  try {
    const info = await api('clinic', isClinic);
    if (id !== requestId) return;
    clinic = info;
    $('name').textContent = clinic.name;
    $('seat').textContent = clinic.seat;
    document.title = clinic.name + ' | 予約体験版';
    const chosen = clinic.services.find(s => s.id === service?.id) ?? clinic.services[0];
    if (!chosen) throw new Error('施術メニューがありません。');
    service = chosen;
    if (reset || !clinic.days.some(d => d.date === date && d.open)) {
      date = clinic.days.find(d => d.open)?.date;
      reset = true;
    }
    page = clinic.days.findIndex(d => d.date === date) < 7 ? 0 : 7;
    $('bookPage').hidden = true;
    $('formPage').hidden = false;
    $('formTab').setAttribute('aria-pressed', 'true');
    $('bookTab').setAttribute('aria-pressed', 'false');
    renderServices();
    renderDates();
    await showTimes(reset);
  } catch (e) {
    if (id !== requestId || hideIfUnauthorized(e)) return;
    note('読み込めませんでした。ページを更新してください。 ' + errorText(e));
  }
}

async function showLedger(forDate: string, message = '') {
  if (!clinic || !forDate) return;
  const id = ++requestId;
  note(message, true);
  $('formPage').hidden = true;
  $('bookPage').hidden = false;
  $('formTab').setAttribute('aria-pressed', 'false');
  $('bookTab').setAttribute('aria-pressed', 'true');
  $('bookDate').value = forDate;
  $('bookings').replaceChildren();
  $('count').textContent = '確認中…';
  try {
    const entries = await api('bookings?date=' + encodeURIComponent(forDate), isLedger);
    if (id !== requestId) return;
    if (entries.some(b => b.date !== forDate)) throw new Error('指定した日の台帳を確認できませんでした。');
    $('count').textContent = '予約 ' + entries.filter(b => b.status === 'booked').length + '件';
    if (!entries.length) $('bookings').append(tag('p', 'この日の予約はありません。', 'empty'));
    for (const b of entries) {
      const active = b.status === 'booked';
      const row = tag('div', '', 'entry ' + b.status);
      row.append(tag('b', b.time + ' – ' + b.end), tag('span', b.serviceName),
        tag('span', '#' + b.code, 'code'), tag('small', active ? '予約済み' : '取消済み'));
      if (active) {
        const cancel = tag('button', 'キャンセル');
        cancel.onclick = () => cancelBooking(b);
        row.append(cancel);
      }
      $('bookings').append(row);
    }
  } catch(e) {
    if (id !== requestId || hideIfUnauthorized(e)) return;
    $('count').textContent = '';
    note(message + errorText(e));
  }
}
$('formTab').onclick = () => showForm();
$('bookTab').onclick = () => clinic ? showLedger(date || clinic.today) : showForm(true);
$('reload').onclick = () => showLedger($('bookDate').value || clinic.today);
$('bookDate').onchange = () => showLedger($('bookDate').value || clinic.today);

const modal = $('modal');
const buttons = [$('apply'), $('back')];
let dialogId = 0;
function confirmAction(details: string, action: NewBooking | Booking) {
  const id = ++dialogId;
  ++requestId;
  const cancel = 'id' in action;
  buttons.forEach(b => b.disabled = false);
  $('modalTitle').textContent = cancel ? '予約をキャンセルしますか' : 'ご予約内容の確認';
  $('details').textContent = details;
  $('error').textContent = '';
  $('back').textContent = '戻る';
  $('back').onclick = () => modal.close();
  $('apply').textContent = cancel ? 'キャンセルを確定' : 'デモ予約を確定';
  $('apply').classList.toggle('danger', cancel);
  $('apply').onclick = async () => {
    if (id !== dialogId || $('apply').disabled) return;
    buttons.forEach(b => b.disabled = true);
    try {
      const b = cancel
        ? await api('cancel', isBooking, {id: action.id})
        : await api('bookings', isBooking, action);
      if (id !== dialogId) return;
      // 確定したら画面を操作できるようにし、台帳や空き枠の更新は別に進める。
      if (cancel) {
        if (b.status !== 'cancelled' || b.id !== action.id) throw new Error(uncertain);
        modal.close();
        void showLedger(b.date, b.time + ' の予約をキャンセルしました。');
      } else {
        if (b.status !== 'booked' || b.date !== action.date || b.time !== action.time ||
            b.serviceId !== action.serviceId) throw new Error(uncertain);
        showReceipt(b);
        void showTimes();
      }
    } catch(e) {
      if (id !== dialogId) return;
      $('error').textContent = errorText(e);
      $('apply').onclick = () => modal.close();
      $('apply').textContent = '閉じる';
      if (hideIfUnauthorized(e)) return;
      if (cancel) void showLedger(action.date);
      else void showForm();
    } finally {
      if (id === dialogId) buttons.forEach(b => b.disabled = false);
    }
  };
  modal.showModal();
}
modal.oncancel = e => { if ($('apply').disabled) e.preventDefault(); };

function showReceipt(b: Booking) {
  $('modalTitle').textContent = 'デモ予約が完了しました';
  $('details').textContent = ['予約番号　#' + b.code, b.serviceName + '　' + yen(b.price),
    dateText(b.date), b.time + ' 〜 ' + b.end].join('\n');
  $('back').textContent = '閉じる';
  $('apply').textContent = '台帳で確認';
  $('apply').onclick = () => {
    modal.close();
    void showLedger(b.date);
    window.scrollTo(0,0);
  };
}
$('review').onclick = () => {
  if (!slot || !date) return;
  const description = [service.name + '　' + yen(service.price), dateText(date),
    slot.time + ' 〜 ' + slot.end].join('\n');
  confirmAction(description, {date, serviceId:service.id, time:slot.time, quote:service.quote});
};
function cancelBooking(b: Booking) {
  confirmAction(b.serviceName + '　#' + b.code + '\n' +
    b.date.slice(0,4) + '年' + dateText(b.date) + ' ' + b.time + ' 〜 ' + b.end, b);
}

showForm(true);
