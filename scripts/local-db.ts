// ローカル体験と結合テストで同じマイグレーション・RPCを使う。実際のSupabaseには接続しない。
import { readdirSync, readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import type { Send } from '../src/supabase.ts'

export async function createDatabase() {
  const pg = new PGlite()
  try {
    await pg.exec('create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;')
    const dir = new URL('../supabase/migrations/', import.meta.url)
    for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
      await pg.exec(readFileSync(new URL(file, dir), 'utf8'))
    }
    return pg
  } catch (error) {
    await pg.close()
    throw error
  }
}

function isParams(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function localRpc(pg: PGlite): Send {
  return async (url, init) => {
    const p: unknown = JSON.parse(String(init.body))
    if (!isParams(p)) return new Response(null, {status:400})
    const operations = new Map<string, [string, unknown[]]>([
      ['/rest/v1/rpc/clinic_list', ['select row_to_json(r) as item from public.clinic_list($1,$2,$3) r',
        [p.p_workspace, p.p_date, p.p_active_only]]],
      ['/rest/v1/rpc/clinic_book', ['select row_to_json(r) as item from public.clinic_book($1,$2,$3,$4,$5,$6,$7) r',
        [p.p_workspace, p.p_date, p.p_start_time, p.p_end_time, p.p_service_id, p.p_service_name, p.p_price]]],
      ['/rest/v1/rpc/clinic_cancel', ['select row_to_json(r) as item from public.clinic_cancel($1,$2) r',
        [p.p_workspace, p.p_id]]],
    ])
    const operation = operations.get(new URL(url).pathname)
    if (!operation) return new Response(null, {status:404})
    try {
      const {rows} = await pg.query<{item: unknown}>(...operation)
      return Response.json(rows.map(row => row.item), {headers:{'Content-Range':'*/' + rows.length}})
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === '23P01') {
        return Response.json({code:'23P01'}, {status:409})
      }
      throw error
    }
  }
}
