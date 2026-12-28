// Shared PGlite harness for local demo and integration tests (zero cloud credentials).
import { readdirSync, readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { isRecord } from '../src/shared/validation.ts'
import type { Send } from '../src/supabase.ts'

export async function createDatabase() {
  const pg = new PGlite()
  try {
    await pg.exec(
      'create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;',
    )
    const dir = new URL('../supabase/migrations/', import.meta.url)
    for (const file of readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      await pg.exec(readFileSync(new URL(file, dir), 'utf8'))
    }
    return pg
  } catch (error) {
    await pg.close()
    throw error
  }
}

// Supabase silently drops rows beyond `max_rows` (supabase/config.toml), so do the same here.
const MAX_ROWS = 1000

const MAPPED_PG_CODES = new Set(['23P01', 'P0003', 'P0004', 'P0005', 'P0006'])

export function localRpc(pg: PGlite): Send {
  return async (url, init) => {
    const p: unknown = JSON.parse(String(init.body))
    if (!isRecord(p)) return new Response(null, { status: 400 })
    const operations = new Map<string, [string, unknown[]]>([
      [
        '/rest/v1/rpc/clinic_list',
        [
          'select row_to_json(r) as item from public.clinic_list($1,$2,$3) r',
          [p.p_workspace, p.p_date, p.p_active_only],
        ],
      ],
      [
        '/rest/v1/rpc/clinic_book',
        [
          'select row_to_json(r) as item from public.clinic_book($1,$2,$3,$4,$5,$6,$7) r',
          [
            p.p_workspace,
            p.p_date,
            p.p_start_time,
            p.p_end_time,
            p.p_service_id,
            p.p_service_name,
            p.p_price,
          ],
        ],
      ],
      [
        '/rest/v1/rpc/clinic_cancel',
        [
          'select row_to_json(r) as item from public.clinic_cancel($1,$2) r',
          [p.p_workspace, p.p_id],
        ],
      ],
      [
        '/rest/v1/rpc/clinic_busy_slots',
        [
          'select row_to_json(r) as item from public.clinic_busy_slots($1,$2,$3) r',
          [p.p_workspace, p.p_from, p.p_to],
        ],
      ],
      [
        '/rest/v1/rpc/clinic_bookings_page',
        [
          'select row_to_json(r) as item from public.clinic_bookings_page($1,$2,$3,$4,$5) r',
          [p.p_workspace, p.p_date, p.p_active_only, p.p_limit, p.p_offset],
        ],
      ],
      [
        '/rest/v1/rpc/clinic_create_booking',
        [
          'select row_to_json(r) as item from public.clinic_create_booking($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) r',
          [
            p.p_workspace,
            p.p_date,
            p.p_start_time,
            p.p_end_time,
            p.p_service_id,
            p.p_service_name,
            p.p_price,
            p.p_customer_name ?? null,
            p.p_customer_contact ?? null,
            p.p_notes ?? null,
            p.p_cancel_token_hash ?? null,
            p.p_idempotency_key ?? null,
            p.p_service_end_time ?? null,
          ],
        ],
      ],
      [
        '/rest/v1/rpc/clinic_cancel_booking',
        [
          'select row_to_json(r) as item from public.clinic_cancel_booking($1,$2,$3,$4) r',
          [p.p_workspace, p.p_id, p.p_min_date ?? null, p.p_min_time ?? null],
        ],
      ],
      [
        '/rest/v1/rpc/clinic_erase_customer',
        [
          'select row_to_json(r) as item from public.clinic_erase_customer($1,$2,$3,$4) r',
          [p.p_workspace, p.p_id, p.p_min_date ?? null, p.p_min_time ?? null],
        ],
      ],
      [
        '/rest/v1/rpc/clinic_cancel_by_token',
        [
          'select row_to_json(r) as item from public.clinic_cancel_by_token($1,$2,$3,$4) r',
          [p.p_workspace, p.p_cancel_token_hash, p.p_min_date ?? null, p.p_min_time ?? null],
        ],
      ],
    ])
    const operation = operations.get(new URL(url).pathname)
    if (!operation) return new Response(null, { status: 404 })
    try {
      const { rows } = await pg.query<{ item: unknown }>(...operation)
      return Response.json(
        rows.slice(0, MAX_ROWS).map((row) => row.item),
        { headers: { 'Content-Range': `*/${rows.length}` } },
      )
    } catch (error) {
      const pgCode =
        error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : undefined
      if (pgCode && MAPPED_PG_CODES.has(pgCode)) {
        return Response.json({ code: pgCode }, { status: 409 })
      }
      throw error
    }
  }
}
