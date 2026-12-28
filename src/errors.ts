export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_DATE'
  | 'INVALID_SLOT'
  | 'OUT_OF_BOOKING_WINDOW'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'SLOT_CONFLICT'
  | 'QUOTE_STALE'
  | 'BOOKING_CUTOFF'
  | 'PAST_BOOKING_CANCEL_FORBIDDEN'
  | 'ALREADY_CANCELLED'
  | 'ACTIVE_BOOKING_ERASE_FORBIDDEN'
  | 'IDEMPOTENCY_CONFLICT'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR'
  | 'UPSTREAM_ERROR'
  | 'NOT_CONFIGURED'

const defaultCode = (status: number): ErrorCode => {
  switch (status) {
    case 400:
      return 'VALIDATION_ERROR'
    case 401:
      return 'UNAUTHORIZED'
    case 403:
      return 'FORBIDDEN'
    case 404:
      return 'NOT_FOUND'
    case 405:
      return 'METHOD_NOT_ALLOWED'
    case 409:
      return 'SLOT_CONFLICT'
    case 413:
      return 'PAYLOAD_TOO_LARGE'
    case 429:
      return 'RATE_LIMITED'
    case 502:
      return 'UPSTREAM_ERROR'
    case 503:
      return 'NOT_CONFIGURED'
    default:
      return 'INTERNAL_ERROR'
  }
}

export class BookingError extends Error {
  readonly status: number
  readonly code: ErrorCode

  constructor(status: number, message: string, code: ErrorCode = defaultCode(status)) {
    super(message)
    this.name = 'BookingError'
    this.status = status
    this.code = code
  }
}
