import type { AuthMode } from './shared/types.ts'

export const APP_VERSION = '0.6.0'

const ERROR_CODES = [
  'VALIDATION_ERROR',
  'INVALID_DATE',
  'INVALID_SLOT',
  'OUT_OF_BOOKING_WINDOW',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'SLOT_CONFLICT',
  'QUOTE_STALE',
  'BOOKING_CUTOFF',
  'PAST_BOOKING_CANCEL_FORBIDDEN',
  'ALREADY_CANCELLED',
  'ACTIVE_BOOKING_ERASE_FORBIDDEN',
  'IDEMPOTENCY_CONFLICT',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'UPSTREAM_ERROR',
  'NOT_CONFIGURED',
] as const

export function buildOpenApiSpec(origin: string, clinicName: string, timezone: string) {
  return {
    openapi: '3.1.0',
    info: {
      title: `${clinicName} Booking API`,
      version: APP_VERSION,
      description:
        `Appointment booking API for ${clinicName} (timezone: ${timezone}). ` +
        'Designed for web frontends, integrations, and AI agents. ' +
        'Also exposes a stateless MCP JSON-RPC 2.0 endpoint at POST /api/mcp.',
    },
    servers: [{ url: origin }],
    components: {
      securitySchemes: {
        AdminBearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Admin API token required for /api/admin/* endpoints and admin MCP tools.',
        },
      },
      schemas: {
        ApiError: {
          type: 'object',
          required: ['error', 'code'],
          properties: {
            error: { type: 'string' },
            code: { type: 'string', enum: [...ERROR_CODES] },
          },
        },
        PublishedService: {
          type: 'object',
          required: ['id', 'name', 'minutes', 'bufferMinutes', 'price', 'quote'],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            minutes: { type: 'integer' },
            bufferMinutes: { type: 'integer' },
            price: { type: 'integer' },
            quote: {
              type: 'string',
              description:
                'Snapshot of the current terms (not signed). Send it back unchanged on POST /api/bookings; the server compares it with the current menu and never trusts prices from it.',
            },
          },
        },
        DayAvailability: {
          type: 'object',
          required: ['date', 'open', 'availableCount', 'firstAvailableTime'],
          properties: {
            date: { type: 'string', format: 'date' },
            open: { type: 'boolean' },
            availableCount: { type: 'integer' },
            firstAvailableTime: { type: ['string', 'null'] },
          },
        },
        Slot: {
          type: 'object',
          required: ['time', 'end', 'available'],
          properties: {
            time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' },
            end: {
              type: 'string',
              pattern: '^([01]\\d|2[0-3]):[0-5]\\d$',
              description: 'When the treatment ends. Any bufferMinutes after it are not included.',
            },
            available: { type: 'boolean' },
          },
        },
        Booking: {
          type: 'object',
          required: [
            'id',
            'code',
            'date',
            'time',
            'end',
            'serviceId',
            'serviceName',
            'price',
            'status',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            code: { type: 'string', pattern: '^[A-F0-9]{10}$' },
            date: { type: 'string', format: 'date' },
            time: { type: 'string' },
            end: {
              type: 'string',
              description: 'When the treatment ends. Any bufferMinutes after it are not included.',
            },
            serviceId: { type: 'string' },
            serviceName: { type: 'string' },
            price: { type: 'integer' },
            status: { type: 'string', enum: ['booked', 'cancelled'] },
          },
        },
        CreatedBooking: {
          allOf: [
            { $ref: '#/components/schemas/Booking' },
            {
              type: 'object',
              properties: {
                cancelToken: {
                  type: 'string',
                  description:
                    'Cryptographic token returned on creation, and again when the same request is retried with the same UUID Idempotency-Key. Store securely to allow self-service cancellation via POST /api/bookings/cancel.',
                },
              },
            },
          ],
        },
        AdminBooking: {
          allOf: [
            { $ref: '#/components/schemas/Booking' },
            {
              type: 'object',
              properties: {
                customerName: { type: 'string' },
                customerContact: { type: 'string' },
                notes: { type: 'string' },
                cancelledAt: { type: 'string', format: 'date-time' },
                blockedUntil: {
                  type: 'string',
                  description: 'End of the reserved time. Present only when a buffer follows end.',
                },
              },
            },
          ],
        },
        LedgerPage: {
          type: 'object',
          required: ['bookings', 'total', 'limit', 'offset', 'hasMore'],
          properties: {
            bookings: { type: 'array', items: { $ref: '#/components/schemas/AdminBooking' } },
            total: { type: 'integer' },
            limit: { type: 'integer' },
            offset: { type: 'integer' },
            hasMore: { type: 'boolean' },
          },
        },
        CreateBookingRequest: {
          type: 'object',
          required: ['date', 'time', 'serviceId', 'quote'],
          additionalProperties: false,
          properties: {
            date: { type: 'string', format: 'date' },
            time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' },
            serviceId: { type: 'string' },
            quote: { type: 'string' },
            customerName: {
              type: 'string',
              maxLength: 120,
              description: 'Required when listed in requiredCustomerFields from GET /api/clinic.',
            },
            customerContact: {
              type: 'string',
              maxLength: 200,
              description:
                'Email or phone. Required when listed in requiredCustomerFields from GET /api/clinic.',
            },
            notes: { type: 'string', maxLength: 500 },
          },
        },
      },
    },
    paths: {
      '/api/health': {
        get: {
          operationId: 'getHealth',
          summary: 'Health check',
          responses: {
            '200': { description: 'Service is healthy' },
          },
        },
      },
      '/api/clinic': {
        get: {
          operationId: 'getClinicInfo',
          summary: 'Get clinic metadata, services (with quote snapshots), and open days',
          responses: {
            '200': {
              description:
                'Clinic configuration, booking window, and requiredCustomerFields that every booking must include',
            },
          },
        },
      },
      '/api/availability': {
        get: {
          operationId: 'getAvailability',
          summary: 'Get available slot counts across the entire booking window in one call',
          parameters: [
            { name: 'serviceId', in: 'query', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': {
              description: 'Per-day availability summary',
              content: {
                'application/json': {
                  schema: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/DayAvailability' },
                  },
                },
              },
            },
          },
        },
      },
      '/api/slots': {
        get: {
          operationId: 'getSlots',
          summary: 'Get time slots for a specific date and service',
          parameters: [
            {
              name: 'date',
              in: 'query',
              required: true,
              schema: { type: 'string', format: 'date' },
            },
            { name: 'serviceId', in: 'query', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': {
              description: 'Slots for the requested day',
              content: {
                'application/json': {
                  schema: { type: 'array', items: { $ref: '#/components/schemas/Slot' } },
                },
              },
            },
          },
        },
      },
      '/api/bookings': {
        post: {
          operationId: 'createBooking',
          summary: 'Create a booking (supports Idempotency-Key header for safe retries)',
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: false,
              schema: { type: 'string', pattern: '^[a-zA-Z0-9_.:-]{1,128}$' },
              description:
                'Recommended for AI agents and retries to prevent duplicate bookings. Use a random UUID and keep it private: only UUID keys return the cancelToken again on retry.',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreateBookingRequest' },
              },
            },
          },
          responses: {
            '201': {
              description: 'Booking created (returns cancelToken)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/CreatedBooking' },
                },
              },
            },
            '200': {
              description:
                'Idempotent replay of an existing booking (Idempotent-Replayed: true). Includes the same cancelToken when the key is a UUID.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/CreatedBooking' },
                },
              },
            },
            '409': {
              description:
                'Conflict (SLOT_CONFLICT, QUOTE_STALE, BOOKING_CUTOFF, IDEMPOTENCY_CONFLICT)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiError' },
                },
              },
            },
          },
        },
      },
      '/api/bookings/cancel': {
        post: {
          operationId: 'cancelBookingByToken',
          summary: 'Cancel a future booking using the cancelToken returned on creation',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['cancelToken'],
                  additionalProperties: false,
                  properties: { cancelToken: { type: 'string' } },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Booking cancelled',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Booking' } },
              },
            },
            '404': { description: 'Booking not found (NOT_FOUND)' },
            '409': { description: 'ALREADY_CANCELLED or PAST_BOOKING_CANCEL_FORBIDDEN' },
          },
        },
      },
      '/api/admin/bookings': {
        get: {
          operationId: 'adminListBookings',
          summary: 'List paginated bookings for a date (admin only)',
          security: [{ AdminBearerAuth: [] }],
          parameters: [
            {
              name: 'date',
              in: 'query',
              required: true,
              schema: { type: 'string', format: 'date' },
            },
            {
              name: 'limit',
              in: 'query',
              required: false,
              schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
            },
            {
              name: 'offset',
              in: 'query',
              required: false,
              schema: { type: 'integer', minimum: 0, default: 0 },
            },
            {
              name: 'activeOnly',
              in: 'query',
              required: false,
              schema: { type: 'boolean', default: false },
            },
          ],
          responses: {
            '200': {
              description: 'Paginated admin ledger',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/LedgerPage' } },
              },
            },
            '401': { description: 'Unauthorized' },
          },
        },
      },
      '/api/admin/bookings/cancel': {
        post: {
          operationId: 'adminCancelBooking',
          summary: 'Cancel a future booking by ID (admin only)',
          security: [{ AdminBearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id'],
                  additionalProperties: false,
                  properties: { id: { type: 'string', format: 'uuid' } },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Booking cancelled',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/AdminBooking' } },
              },
            },
            '401': { description: 'Unauthorized' },
            '404': { description: 'Booking not found' },
            '409': { description: 'ALREADY_CANCELLED or PAST_BOOKING_CANCEL_FORBIDDEN' },
          },
        },
      },
      '/api/admin/bookings/erase-customer': {
        post: {
          operationId: 'adminEraseCustomer',
          summary:
            'Permanently erase the customer name, contact, and notes of a cancelled or already started booking (admin only)',
          security: [{ AdminBearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id'],
                  additionalProperties: false,
                  properties: { id: { type: 'string', format: 'uuid' } },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Customer data erased. The anonymous booking record remains.',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/AdminBooking' } },
              },
            },
            '401': { description: 'Unauthorized' },
            '404': { description: 'Booking not found' },
            '409': { description: 'ACTIVE_BOOKING_ERASE_FORBIDDEN' },
          },
        },
      },
      '/api/mcp': {
        post: {
          operationId: 'mcpRpc',
          summary: 'Stateless Model Context Protocol (MCP) JSON-RPC 2.0 endpoint for AI agents',
          responses: {
            '200': { description: 'JSON-RPC 2.0 response' },
            '202': { description: 'Notification accepted' },
          },
        },
      },
    },
  }
}

export function buildLlmsTxt(
  origin: string,
  clinicName: string,
  timezone: string,
  authMode: AuthMode,
): string {
  return [
    `# ${clinicName} — Booking API & MCP Guide for AI Agents`,
    '',
    `> Clinic Booking Kit v${APP_VERSION} (timezone: ${timezone}, authMode: ${authMode})`,
    '',
    '## Discovery',
    `- OpenAPI 3.1 Spec: ${origin}/api/openapi.json`,
    `- MCP Endpoint (Streamable HTTP JSON-RPC 2.0): ${origin}/api/mcp`,
    `- Health Check: ${origin}/api/health`,
    '',
    '## Recommended Booking Workflow for Agents',
    `1. Call \`GET ${origin}/api/clinic\` (or MCP tool \`get_clinic_info\`) to fetch services, each service's \`quote\` snapshot, and \`requiredCustomerFields\`.`,
    `2. Call \`GET ${origin}/api/availability?serviceId=<id>\` (or MCP tool \`get_availability\`) to find open dates with available slots in a single request.`,
    `3. Call \`GET ${origin}/api/slots?date=YYYY-MM-DD&serviceId=<id>\` (or MCP tool \`get_slots\`) to inspect exact start/end times.`,
    `4. Call \`POST ${origin}/api/bookings\` (or MCP tool \`create_booking\`) with \`date\`, \`time\`, \`serviceId\`, \`quote\`, every field in \`requiredCustomerFields\` (ask the user; never invent values), optionally the remaining \`customerName\`/\`customerContact\`/\`notes\`, and a new random UUID as the \`Idempotency-Key\` header (or \`idempotencyKey\` tool argument) so retries are safe. If the response is lost, resend the same request with the same key to get the same booking and \`cancelToken\`.`,
    '5. Persist the returned `cancelToken` and `code` securely so the user can cancel later via `POST /api/bookings/cancel` (or MCP tool `cancel_booking`).',
    '',
    '## Error Handling (Machine-Readable `code`)',
    '- `QUOTE_STALE` (409): Service price/duration/name changed. Re-fetch `/api/clinic`, confirm updated terms with the user, then retry.',
    '- `SLOT_CONFLICT` (409): Slot was taken concurrently. Re-fetch `/api/slots` and offer another time.',
    '- `BOOKING_CUTOFF` (409): Slot is past the booking lead-time cutoff. Pick a later time.',
    '- `IDEMPOTENCY_CONFLICT` (409): Same Idempotency-Key reused with different parameters. Generate a new key for a new booking.',
    '- `PAST_BOOKING_CANCEL_FORBIDDEN` (409): Bookings whose start time has already passed cannot be cancelled.',
    '- `RATE_LIMITED` (429): Respect `Retry-After` header before retrying.',
    '',
    '## Admin Operations',
    '- Pass `Authorization: Bearer <ADMIN_API_TOKEN>` on `/api/admin/bookings`, `/api/admin/bookings/cancel`, `/api/admin/bookings/erase-customer`, or `/api/mcp` to unlock `admin_list_bookings`, `admin_cancel_booking`, and `admin_erase_customer`.',
    '',
  ].join('\n')
}
