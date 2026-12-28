import { type AuthContext, requireAdmin } from './auth.ts'
import { BookingError } from './errors.ts'
import { logError } from './logger.ts'
import { APP_VERSION } from './openapi.ts'
import type {
  AdminBooking,
  Booking,
  ClinicInfo,
  CreatedBooking,
  DayAvailability,
  LedgerPage,
  Slot,
} from './shared/types.ts'
import { isRecord } from './shared/validation.ts'

const MCP_PROTOCOL_VERSION = '2025-03-26'

export type BookingServiceActions = {
  getClinicInfo(): ClinicInfo
  getAvailability(serviceId: string): Promise<DayAvailability[]>
  getSlots(date: string, serviceId: string): Promise<Slot[]>
  createBooking(
    input: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<{ booking: CreatedBooking; replayed: boolean }>
  cancelByToken(cancelToken: unknown): Promise<Booking>
  adminListBookings(
    date: unknown,
    limit?: unknown,
    offset?: unknown,
    activeOnly?: unknown,
  ): Promise<LedgerPage>
  adminCancelBooking(id: unknown): Promise<AdminBooking>
  adminEraseCustomer(id: unknown): Promise<AdminBooking>
}

export type McpRateCheck = (kind: 'read' | 'write') => Promise<void>

type ToolDefinition = {
  name: string
  description: string
  annotations: {
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint: boolean
    openWorldHint: boolean
  }
  inputSchema: Record<string, unknown>
}

const PUBLIC_TOOLS: ToolDefinition[] = [
  {
    name: 'get_clinic_info',
    description:
      'Get clinic metadata, timezone, booking window, open days, and services including the quote snapshot required to create a booking.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_availability',
    description:
      'Get per-day available slot counts and first available start time across the booking window for a service in a single call.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['serviceId'],
      additionalProperties: false,
      properties: {
        serviceId: { type: 'string', description: 'Service ID from get_clinic_info.' },
      },
    },
  },
  {
    name: 'get_slots',
    description: 'List all time slots and availability for a specific date and service.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['date', 'serviceId'],
      additionalProperties: false,
      properties: {
        date: { type: 'string', description: 'Date in YYYY-MM-DD format.' },
        serviceId: { type: 'string', description: 'Service ID from get_clinic_info.' },
      },
    },
  },
  {
    name: 'create_booking',
    description:
      'Book an available slot. Always pass the quote from get_clinic_info and a random UUID idempotencyKey so retries are safe. Returns booking details and a cancelToken; retrying with the same UUID returns the same cancelToken.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['date', 'time', 'serviceId', 'quote'],
      additionalProperties: false,
      properties: {
        date: { type: 'string', description: 'Booking date (YYYY-MM-DD).' },
        time: { type: 'string', description: 'Start time (HH:MM).' },
        serviceId: { type: 'string', description: 'Service ID.' },
        quote: { type: 'string', description: 'Quote string from get_clinic_info.' },
        customerName: {
          type: 'string',
          description:
            'Customer name (max 120 chars). Required when listed in requiredCustomerFields from get_clinic_info.',
        },
        customerContact: {
          type: 'string',
          description:
            'Customer email or phone (max 200 chars). Required when listed in requiredCustomerFields from get_clinic_info. Ask the user; never invent a value.',
        },
        notes: { type: 'string', description: 'Optional booking notes (max 500 chars).' },
        idempotencyKey: {
          type: 'string',
          description:
            'Optional unique retry key ([a-zA-Z0-9_.:-], max 128 chars). Use a random UUID and keep it private: only UUID keys return the cancelToken again on retry.',
        },
      },
    },
  },
  {
    name: 'cancel_booking',
    description: 'Cancel a future booking using its cancelToken.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['cancelToken'],
      additionalProperties: false,
      properties: {
        cancelToken: { type: 'string', description: 'Cancel token returned by create_booking.' },
      },
    },
  },
]

const ADMIN_TOOLS: ToolDefinition[] = [
  {
    name: 'admin_list_bookings',
    description: 'List paginated bookings for a date (requires admin Authorization: Bearer token).',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['date'],
      additionalProperties: false,
      properties: {
        date: { type: 'string', description: 'Date in YYYY-MM-DD format.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        offset: { type: 'integer', minimum: 0, default: 0 },
        activeOnly: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'admin_cancel_booking',
    description: 'Cancel a future booking by UUID (requires admin Authorization: Bearer token).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Booking UUID.' },
      },
    },
  },
  {
    name: 'admin_erase_customer',
    description:
      'Permanently erase the customer name, contact, and notes of a cancelled or already started booking (requires admin Authorization: Bearer token). Cannot be undone; confirm with the user first.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Booking UUID.' },
      },
    },
  },
]

const WRITE_TOOLS = new Set([
  'create_booking',
  'cancel_booking',
  'admin_cancel_booking',
  'admin_erase_customer',
])

function rpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id: string | number | null, code: number, message: string, data?: object) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }
}

const requestId = (message: Record<string, unknown>): string | number | null =>
  typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null

function toolSuccess(data: unknown) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  }
}

function toolDomainError(error: BookingError) {
  const payload = { error: error.message, code: error.code, status: error.status }
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  }
}

type McpResponse = { status: number; body?: unknown }

/** Accepts one JSON-RPC message or, as MCP 2025-03-26 requires, a batch of them. */
export async function handleMcpPayload(
  payload: unknown,
  auth: AuthContext,
  actions: BookingServiceActions,
  checkRate: McpRateCheck,
): Promise<McpResponse> {
  if (!Array.isArray(payload)) return handleMcpMessage(payload, auth, actions, checkRate)
  if (payload.length === 0) {
    return { status: 400, body: rpcError(null, -32600, 'Empty batch') }
  }

  const responses: unknown[] = []
  for (const message of payload) {
    const { body } = await handleBatchedMessage(message, auth, actions, checkRate)
    const isNotification =
      isRecord(message) && typeof message.method === 'string' && message.id === undefined
    if (body !== undefined && !isNotification) responses.push(body)
  }
  return responses.length > 0 ? { status: 200, body: responses } : { status: 202 }
}

/** Never throws: a failure must not discard earlier results, such as a new booking's cancelToken. */
async function handleBatchedMessage(
  message: unknown,
  auth: AuthContext,
  actions: BookingServiceActions,
  checkRate: McpRateCheck,
): Promise<McpResponse> {
  const id = isRecord(message) ? requestId(message) : null
  if (isRecord(message) && message.method === 'initialize') {
    return { status: 400, body: rpcError(id, -32600, 'initialize must not be part of a batch') }
  }
  try {
    return await handleMcpMessage(message, auth, actions, checkRate)
  } catch (error) {
    if (error instanceof BookingError) {
      const { code, status } = error
      return { status, body: rpcError(id, -32000, error.message, { code, status }) }
    }
    logError('mcp.batch_error', { errorName: error instanceof Error ? error.name : 'unknown' })
    return { status: 500, body: rpcError(id, -32603, 'Internal error') }
  }
}

async function handleMcpMessage(
  payload: unknown,
  auth: AuthContext,
  actions: BookingServiceActions,
  checkRate: McpRateCheck,
): Promise<McpResponse> {
  if (!isRecord(payload) || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
    return { status: 400, body: rpcError(null, -32600, 'Invalid JSON-RPC 2.0 request') }
  }

  const rawId = payload.id
  const isNotification = rawId === undefined
  const id = requestId(payload)

  if (!isNotification && id === null && rawId !== null) {
    return { status: 400, body: rpcError(null, -32600, 'Invalid request id') }
  }

  switch (payload.method) {
    case 'notifications/initialized':
      return { status: 202 }

    case 'ping':
      await checkRate('read')
      return isNotification ? { status: 202 } : { status: 200, body: rpcResult(id, {}) }

    case 'initialize':
      await checkRate('read')
      return {
        status: 200,
        body: rpcResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'clinic-booking-kit', version: APP_VERSION },
        }),
      }

    case 'tools/list':
      await checkRate('read')
      return {
        status: 200,
        body: rpcResult(id, {
          tools: auth.isAdmin ? [...PUBLIC_TOOLS, ...ADMIN_TOOLS] : PUBLIC_TOOLS,
        }),
      }

    case 'tools/call': {
      const params = payload.params
      if (!isRecord(params) || typeof params.name !== 'string') {
        return { status: 200, body: rpcError(id, -32602, 'Invalid tools/call params') }
      }
      const args = params.arguments === undefined ? {} : params.arguments
      if (!isRecord(args)) {
        return { status: 200, body: rpcError(id, -32602, 'Tool arguments must be an object') }
      }
      const toolName = params.name
      await checkRate(WRITE_TOOLS.has(toolName) ? 'write' : 'read')

      try {
        switch (toolName) {
          case 'get_clinic_info':
            return { status: 200, body: rpcResult(id, toolSuccess(actions.getClinicInfo())) }

          case 'get_availability': {
            if (typeof args.serviceId !== 'string') {
              throw new BookingError(400, 'serviceId を指定してください。', 'VALIDATION_ERROR')
            }
            const data = await actions.getAvailability(args.serviceId)
            return { status: 200, body: rpcResult(id, toolSuccess({ days: data })) }
          }

          case 'get_slots': {
            if (typeof args.date !== 'string' || typeof args.serviceId !== 'string') {
              throw new BookingError(
                400,
                'date と serviceId を指定してください。',
                'VALIDATION_ERROR',
              )
            }
            const data = await actions.getSlots(args.date, args.serviceId)
            return { status: 200, body: rpcResult(id, toolSuccess({ slots: data })) }
          }

          case 'create_booking': {
            const { idempotencyKey, ...rest } = args
            if (idempotencyKey !== undefined && typeof idempotencyKey !== 'string') {
              throw new BookingError(
                400,
                'idempotencyKey は文字列で指定してください。',
                'VALIDATION_ERROR',
              )
            }
            const result = await actions.createBooking(rest, idempotencyKey)
            return {
              status: 200,
              body: rpcResult(
                id,
                toolSuccess({ booking: result.booking, replayed: result.replayed }),
              ),
            }
          }

          case 'cancel_booking': {
            const booking = await actions.cancelByToken(args.cancelToken)
            return { status: 200, body: rpcResult(id, toolSuccess({ booking })) }
          }

          case 'admin_list_bookings': {
            requireAdmin(auth)
            const page = await actions.adminListBookings(
              args.date,
              args.limit,
              args.offset,
              args.activeOnly,
            )
            return { status: 200, body: rpcResult(id, toolSuccess(page)) }
          }

          case 'admin_cancel_booking': {
            requireAdmin(auth)
            const booking = await actions.adminCancelBooking(args.id)
            return { status: 200, body: rpcResult(id, toolSuccess({ booking })) }
          }

          case 'admin_erase_customer': {
            requireAdmin(auth)
            const booking = await actions.adminEraseCustomer(args.id)
            return { status: 200, body: rpcResult(id, toolSuccess({ booking })) }
          }

          default:
            return { status: 200, body: rpcError(id, -32601, `Unknown tool: ${toolName}`) }
        }
      } catch (error) {
        if (error instanceof BookingError) {
          if (error.status === 429) throw error
          return { status: 200, body: rpcResult(id, toolDomainError(error)) }
        }
        throw error
      }
    }

    default:
      return isNotification
        ? { status: 202 }
        : { status: 200, body: rpcError(id, -32601, `Method not found: ${payload.method}`) }
  }
}
