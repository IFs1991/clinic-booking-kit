// Time zone conversion shared by the Worker (slots) and the browser (.ics export).
// Constructing Intl.DateTimeFormat dominates CPU time, so keep one per configured time zone.
const zonedFormatters = new Map<string, Intl.DateTimeFormat>()

function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = zonedFormatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    zonedFormatters.set(timeZone, formatter)
  }
  return formatter
}

export function getZonedParts(instant: Date, timeZone: string) {
  const map: Record<string, string> = {}
  for (const part of zonedFormatter(timeZone).formatToParts(instant)) {
    if (part.type !== 'literal') map[part.type] = part.value
  }
  const hour = map.hour === '24' ? '00' : (map.hour ?? '00')
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    date: `${map.year}-${map.month}-${map.day}`,
    hour,
    minute: map.minute ?? '00',
    second: map.second ?? '00',
  }
}

/** Whether a booking's start has passed, by the same minute-level rule the server applies. */
export function hasStarted(
  booking: { date: string; time: string },
  timeZone: string,
  now = new Date(),
): boolean {
  const p = getZonedParts(now, timeZone)
  return `${booking.date} ${booking.time}` < `${p.date} ${p.hour}:${p.minute}`
}

/** The instant when a clock in `timeZone` shows `date` and `time`. */
export function zonedToUtcMs(date: string, time: string, timeZone: string): number {
  const guess = Date.parse(`${date}T${time}:00Z`)
  const asUtc = (ms: number) => {
    const p = getZonedParts(new Date(ms), timeZone)
    return Date.parse(`${p.date}T${p.hour}:${p.minute}:${p.second}Z`)
  }
  const offset1 = asUtc(guess) - guess
  const candidate = guess - offset1
  const offset2 = asUtc(candidate) - candidate
  return guess - offset2
}
