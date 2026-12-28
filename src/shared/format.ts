// Display formats that follow `locale` in clinic.json.

// A calendar date has no time zone, so format it in UTC to keep the same day everywhere.
const format = (isoDate: string, locale: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' }).format(
    new Date(`${isoDate}T00:00:00Z`),
  )

export function formatDate(isoDate: string, locale: string, options: { year?: boolean } = {}) {
  return format(isoDate, locale, {
    ...(options.year ? { year: 'numeric' } : {}),
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  })
}

export function formatWeekday(isoDate: string, locale: string) {
  return format(isoDate, locale, { weekday: 'short' })
}
