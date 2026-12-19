export type Service = { id: string, name: string, minutes: number, price: number }
export type Clinic = {
  name: string, hours: [string, string][], closedWeekdays: number[],
  stepMinutes: number, services: Service[]
}
export type Booking = {
  id: string, code: string, date: string, time: string, end: string,
  serviceId: string, serviceName: string, price: number, status: 'booked' | 'cancelled'
}
export type Slot = { time: string, end: string, available: boolean }

export class BookingError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const dayMs = 86_400_000
const jstMs = 9 * 3_600_000
const minutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3))
const clock = (n: number) => [Math.floor(n / 60), n % 60].map(x => String(x).padStart(2, '0')).join(':')

function checkConfig(input: unknown): asserts input is Clinic {
  const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
  const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
  const int = (v: unknown, max: number, min = 0) =>
    typeof v === 'number' && Number.isInteger(v) && min <= v && v <= max
  const validClock = (v: unknown) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)
  if (!record(input) || !text(input.name) || !int(input.stepMinutes, 1440, 1))
    throw new Error('clinic.json の name と stepMinutes を確認してください。')
  const { hours, closedWeekdays, services } = input
  if (!Array.isArray(closedWeekdays) || !closedWeekdays.every(d => int(d, 6)))
    throw new Error('closedWeekdays は日曜を0とする0〜6の配列で指定してください。')
  if (!Array.isArray(hours) || !hours.length ||
    !hours.every((pair, i) => Array.isArray(pair) && pair.length === 2 &&
      pair.every(validClock) && pair[0] < pair[1] && (i === 0 || hours[i - 1][1] <= pair[0])))
    throw new Error('hours には重複しない営業時間を早い順に HH:MM で指定してください。')
  const longest = Math.max(...hours.map(([a, b]) => minutes(b) - minutes(a)))
  if (!Array.isArray(services) || !services.length ||
    !services.every(s => record(s) && text(s.id) && /^[a-zA-Z0-9_-]{1,64}$/.test(s.id) &&
      text(s.name) && Array.from(s.name).length <= 120 &&
      int(s.minutes, longest, 1) && int(s.price, 2_147_483_647)) ||
    new Set(services.map(s => s.id)).size !== services.length)
    throw new Error('services の ID・名称・施術時間・料金と、IDの重複を確認してください。')
}

export function isDate(date: unknown): date is string {
  const instant = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && !date.startsWith('0000')
    ? Date.parse(date + 'T00:00:00Z') : NaN
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === date
}

export function validateDate(date: string): void {
  if (!isDate(date)) throw new BookingError(400, '日付を YYYY-MM-DD で指定してください。')
}

export function scheduleFor(config: unknown, now: () => Date = () => new Date()) {
  checkConfig(config)
  const clinic = structuredClone(config)
  // 確認画面との照合には公開項目だけを使う。予約時の料金・時間は常にサーバーで決める。
  const services = clinic.services.map(({ id, name, minutes, price }) => ({
    id, name, minutes, price, quote: JSON.stringify([id, name, minutes, price]),
  }))

  function calendar(instant: Date) {
    // UTC+9 にずらし、実行環境のタイムゾーンによる日付のずれを防ぐ。
    return Array.from({ length: 14 }, (_, i) => {
      const d = new Date(instant.getTime() + jstMs + i * dayMs)
      return { date: d.toISOString().slice(0, 10), open: !clinic.closedWeekdays.includes(d.getUTCDay()) }
    })
  }

  function info() {
    const days = calendar(now())
    const [today] = days
    if (!today) throw new Error('本日の日付を取得できませんでした。')
    return { name: clinic.name, services: structuredClone(services), today: today.date, days }
  }

  function schedule(date: string, service: Service, busy: Booking[]) {
    const instant = now()
    const day = calendar(instant).find(d => d.date === date)
    if (!day) throw new BookingError(400, '本日から14日間の日付を選んでください。')
    const active = busy.filter(b => b.date === date && b.status === 'booked')
    const slots: Slot[] = []
    for (const [from, to] of day.open ? clinic.hours : []) {
      for (let m = minutes(from); m + service.minutes <= minutes(to); m += clinic.stepMinutes) {
        const time = clock(m)
        const end = clock(m + service.minutes)
        const future = Date.parse(date + 'T' + time + ':00+09:00') >= instant.getTime()
        // 終了と開始が同じなら隣接する別枠として扱う。
        const available = future && !active.some(b => b.time < end && time < b.end)
        slots.push({ time, end, available })
      }
    }
    return slots
  }

  function prepare(date: string, time: string, serviceId: string, quote: string) {
    const service = services.find(s => s.id === serviceId)
    if (!service || service.quote !== quote)
      throw new BookingError(409, 'メニューが変更されました。最新の内容を確認して選び直してください。')
    // 直前に別の予約が入る場合もあるため、重複の最終判定はDBの排他制約で行う。
    const slot = schedule(date, service, []).find(s => s.time === time)
    if (!slot) throw new BookingError(400, '営業時間内の予約枠を選んでください。')
    if (!slot.available) throw new BookingError(409, 'この枠は予約できません。別の時間を選んでください。')
    return { date, time, end: slot.end, serviceId, serviceName: service.name, price: service.price }
  }

  function slots(date: string, serviceId: string, busy: Booking[]) {
    const service = services.find(s => s.id === serviceId)
    if (!service) throw new BookingError(400, 'メニューを選んでください。')
    return schedule(date, service, busy)
  }

  return { info, prepare, slots }
}
