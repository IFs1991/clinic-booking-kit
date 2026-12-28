import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDemo, listen } from '../scripts/demo.ts'

type RpcResponse = {
  jsonrpc: string
  id: number | string | null
  result?: {
    tools?: { name: string }[]
    isError?: boolean
    structuredContent?: Record<string, unknown>
    protocolVersion?: string
  }
  error?: { code: number; message: string }
}

test('MCP エンドポイントで公開予約フロー・冪等リトライ・セルフキャンセル・管理ツールを実行できる', async (t) => {
  const demo = await createDemo()
  t.after(() => demo.close())
  const server = await listen(demo.fetch)
  t.after(() => server.close())

  let seq = 0
  async function rpc(method: string, params?: unknown, admin = false): Promise<RpcResponse> {
    const res = await fetch(`${server.origin}/api/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(admin ? { Authorization: `Bearer ${demo.adminToken}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
    })
    assert.equal(res.status, 200)
    return (await res.json()) as RpcResponse
  }

  // Handshake & notifications/initialized
  const init = await rpc('initialize', {
    protocolVersion: '2025-03-26',
    clientInfo: { name: 'test' },
  })
  assert.ok(init.result?.protocolVersion)

  const notif = await fetch(`${server.origin}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  })
  assert.equal(notif.status, 202)

  // Public tools/list excludes admin tools; admin tools/list includes them
  const pubList = await rpc('tools/list')
  const pubNames = pubList.result?.tools?.map((tool) => tool.name) ?? []
  assert.ok(pubNames.includes('create_booking'))
  assert.ok(!pubNames.includes('admin_list_bookings'))

  const adminList = await rpc('tools/list', undefined, true)
  const adminNames = adminList.result?.tools?.map((tool) => tool.name) ?? []
  assert.ok(adminNames.includes('admin_list_bookings'))
  assert.ok(adminNames.includes('admin_cancel_booking'))
  assert.ok(adminNames.includes('admin_erase_customer'))

  // Unauthorized admin tool call returns structured isError
  const denied = await rpc('tools/call', {
    name: 'admin_list_bookings',
    arguments: { date: '2027-02-01' },
  })
  assert.equal(denied.result?.isError, true)
  assert.equal(denied.result?.structuredContent?.code, 'UNAUTHORIZED')

  // Full agent workflow: get_clinic_info -> get_availability -> get_slots -> create_booking
  const clinicRes = await rpc('tools/call', { name: 'get_clinic_info', arguments: {} })
  const clinicData = clinicRes.result?.structuredContent as {
    services: { id: string; quote: string }[]
  }
  const [service] = clinicData.services
  assert.ok(service)

  const availRes = await rpc('tools/call', {
    name: 'get_availability',
    arguments: { serviceId: service.id },
  })
  const availStructured = availRes.result?.structuredContent
  assert.ok(availStructured)
  const availDays = (
    availStructured as {
      days: {
        date: string
        open: boolean
        availableCount: number
        firstAvailableTime: string | null
      }[]
    }
  ).days
  const targetDay = availDays.slice(1).find((d) => d.open && d.availableCount > 0)
  assert.ok(targetDay?.firstAvailableTime)

  const slotsRes = await rpc('tools/call', {
    name: 'get_slots',
    arguments: { date: targetDay.date, serviceId: service.id },
  })
  const slotsStructured = slotsRes.result?.structuredContent
  assert.ok(slotsStructured)
  const slots = (slotsStructured as { slots: { time: string; available: boolean }[] }).slots
  const openSlot = slots.find((s) => s.available)
  assert.ok(openSlot)

  const createArgs = {
    date: targetDay.date,
    time: openSlot.time,
    serviceId: service.id,
    quote: service.quote,
    customerName: 'MCP Agent User',
    customerContact: 'agent@example.com',
    idempotencyKey: crypto.randomUUID(),
  }
  const created = await rpc('tools/call', { name: 'create_booking', arguments: createArgs })
  assert.ok(!created.result?.isError)
  const createdData = created.result?.structuredContent as {
    booking: { id: string; code: string; cancelToken?: string }
    replayed: boolean
  }
  assert.equal(createdData.replayed, false)
  assert.ok(createdData.booking.cancelToken)

  // Safe idempotent retry returns existing booking with replayed=true
  const retry = await rpc('tools/call', { name: 'create_booking', arguments: createArgs })
  const retryData = retry.result?.structuredContent as {
    booking: { id: string; cancelToken?: string }
    replayed: boolean
  }
  assert.equal(retryData.replayed, true)
  assert.equal(retryData.booking.id, createdData.booking.id)
  assert.equal(retryData.booking.cancelToken, createdData.booking.cancelToken)

  // Different key for same slot returns structured SLOT_CONFLICT
  const conflict = await rpc('tools/call', {
    name: 'create_booking',
    arguments: { ...createArgs, idempotencyKey: 'mcp-retry-key-2' },
  })
  assert.equal(conflict.result?.isError, true)
  assert.equal(conflict.result?.structuredContent?.code, 'SLOT_CONFLICT')

  // Admin lists bookings and sees customerName
  const ledger = await rpc(
    'tools/call',
    { name: 'admin_list_bookings', arguments: { date: targetDay.date } },
    true,
  )
  const ledgerData = ledger.result?.structuredContent as {
    total: number
    bookings: { id: string; customerName?: string }[]
  }
  assert.equal(ledgerData.total, 1)
  assert.equal(ledgerData.bookings[0]?.customerName, 'MCP Agent User')

  // Self-service cancel by cancelToken frees the slot
  const cancelled = await rpc('tools/call', {
    name: 'cancel_booking',
    arguments: { cancelToken: createdData.booking.cancelToken },
  })
  assert.ok(!cancelled.result?.isError)

  // Erasing customer data needs the admin token, and then works on the cancelled booking
  const erase = { name: 'admin_erase_customer', arguments: { id: createdData.booking.id } }
  const eraseDenied = await rpc('tools/call', erase)
  assert.equal(eraseDenied.result?.structuredContent?.code, 'UNAUTHORIZED')
  const erased = await rpc('tools/call', erase, true)
  assert.equal(erased.result?.isError, undefined)
  const erasedBooking = erased.result?.structuredContent?.booking as Record<string, unknown>
  assert.equal(erasedBooking.id, createdData.booking.id)
  assert.equal(erasedBooking.customerName, undefined)

  const rebooked = await rpc('tools/call', {
    name: 'create_booking',
    arguments: { ...createArgs, idempotencyKey: 'mcp-retry-key-3' },
  })
  assert.ok(!rebooked.result?.isError)
})
