export type LogFields = Record<string, string | number | boolean | null | undefined>

export function logError(event: string, fields: LogFields = {}): void {
  console.error(
    JSON.stringify({
      level: 'error',
      event,
      timestamp: new Date().toISOString(),
      ...fields,
    }),
  )
}

export function logWarn(event: string, fields: LogFields = {}): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event,
      timestamp: new Date().toISOString(),
      ...fields,
    }),
  )
}
