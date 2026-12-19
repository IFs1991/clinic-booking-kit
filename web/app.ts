// ブラウザは同一オリジンの /api/ だけを呼び出す。DBの鍵は受け取らない。
export {};

type Service = { id: string; name: string; minutes: number; price: number };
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
  serviceId: string; serviceName: string; status: 'booked' | 'cancelled';
};
type Payload = {date: string; serviceId: string; time: string} | {id: string};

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
async function api<T>(path: string, body?: Payload): Promise<T> {
  const res = await fetch('/api/' + path, body ? {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Clinic-Demo': '1' },
    body: JSON.stringify(body)
  } : {});
  if (res.status === 401 || res.status === 403) {
    $('bookings').replaceChildren();
    $('bookPage').hidden = true;
    $('formPage').hidden = true;
    note('認証や有効期限を確認して、画面を開き直してください。');
  }
  const data: unknown = await res.json();
  if (!res.ok) {
    const detail = data && typeof data === 'object' && 'error' in data ? data.error : null;
    throw new Error(typeof detail === 'string' ? detail : '通信に失敗しました。');
  }
  return data as T;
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
      const times = await api<Slot[]>('slots?' + new URLSearchParams({ date: candidate, serviceId: service.id }));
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
    if (id === requestId) $('slotMessage').textContent = errorText(e) + ' 画面を更新してください。';
  }
}

async function showForm(reset = false) {
  note();
  const id = ++requestId;
  try {
    const info = await api<Clinic>('clinic');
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
    const entries = await api<Booking[]>('bookings?date=' + encodeURIComponent(forDate));
    if (id !== requestId) return;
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
    if (id === requestId) {
      $('count').textContent = '';
      note(errorText(e));
    }
  }
}
$('formTab').onclick = () => showForm();
$('bookTab').onclick = () => clinic ? showLedger(date || clinic.today) : showForm(true);
$('reload').onclick = () => showLedger($('bookDate').value || clinic.today);
$('bookDate').onchange = () => showLedger($('bookDate').value || clinic.today);

const modal = $('modal');
const buttons = [$('apply'), $('back')];
function confirmAction(title: string, details: string, label: string, action: () => Promise<void>, danger = false) {
  $('modalTitle').textContent = title;
  $('details').textContent = details;
  $('error').textContent = '';
  $('back').textContent = '戻る';
  $('back').onclick = () => modal.close();
  $('apply').textContent = label;
  $('apply').classList.toggle('danger', danger);
  $('apply').onclick = async () => {
    buttons.forEach(b => b.disabled = true);
    try {
      await action();
    } catch(e) {
      $('error').textContent = errorText(e);
      $('apply').onclick = () => modal.close();
      $('apply').textContent = '閉じる';
      if (danger) await showLedger($('bookDate').value);
      else await showForm();
    } finally {
      buttons.forEach(b => b.disabled = false);
    }
  };
  modal.showModal();
}
modal.oncancel = e => { if ($('apply').disabled) e.preventDefault(); };

$('review').onclick = () => {
  if (!slot || !date) return;
  const description = [service.name + '　' + yen(service.price), dateText(date),
    slot.time + ' 〜 ' + slot.end].join('\n');
  const body = {date, serviceId:service.id, time:slot.time};
  confirmAction('ご予約内容の確認', description, 'デモ予約を確定', async () => {
    const b = await api<Booking>('bookings', body);
    $('modalTitle').textContent = 'デモ予約が完了しました';
    $('details').textContent = '予約番号　#' + b.code + '\n' + description;
    $('back').textContent = '閉じる';
    $('apply').textContent = '台帳で確認';
    $('apply').onclick = () => {
      modal.close();
      showLedger(b.date);
      window.scrollTo(0,0);
    };
    await showTimes();
  });
};
function cancelBooking(b: Booking) {
  confirmAction('予約をキャンセルしますか', b.serviceName + '　#' + b.code + '\n' +
    dateText(b.date) + ' ' + b.time + ' 〜 ' + b.end, 'キャンセルを確定', async () => {
    await api<Booking>('cancel', {id:b.id});
    modal.close();
    await showLedger(b.date, b.time + ' の予約をキャンセルしました。');
  }, true);
}

showForm(true);
