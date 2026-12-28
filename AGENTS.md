# AGENTS.md — Guide for AI Coding Agents

This repository (`clinic-booking-kit`) is a lightweight, zero-runtime-dependency OSS appointment booking starter built on TypeScript, Cloudflare Workers (`cf` CLI), Supabase PostgreSQL, and a built-in stateless MCP server (`POST /api/mcp`).

Read this file before modifying code or migrations.

## Architecture Map

| Path | Responsibility |
| --- | --- |
| `clinic.json` / `clinic.schema.json` | Clinic hours, timezone, currency, booking window, lead time, holidays (`closedDates`), per-weekday overrides (`weekdayHours`), and bookable services (`minutes`, `bufferMinutes`, `price`). |
| `src/shared/types.ts`, `validation.ts`, `time.ts`, `format.ts`, `ics.ts` | Single source of truth for domain types, runtime validators, time zone conversion, `locale` date formats, receipt text, and RFC 5545 `.ics` export shared by Worker and Browser. |
| `src/errors.ts` & `src/logger.ts` | `BookingError` with machine-readable `ErrorCode` enum, plus PII/secret-free structured JSON logging. |
| `src/booking.ts` | Pure scheduling rules: timezone-aware calendar, slot calculation, availability summary, and server-side `quote` verification. |
| `src/auth.ts` & `src/access.ts` | Pluggable auth (`public` mode with Bearer admin token + cryptographic `cancelToken`, or opt-in `workshop` multi-seat Basic Auth). |
| `src/supabase.ts` | PostgREST RPC client (supports hosted Supabase, custom domains, and local `supabase start`), strict response validation, and PG error code mapping. |
| `src/notify.ts` | Optional async HMAC-SHA256 signed webhook dispatcher executed via `ctx.waitUntil`. |
| `src/mcp.ts` & `src/openapi.ts` | Stateless Streamable HTTP MCP JSON-RPC 2.0 endpoint (`POST /api/mcp`), OpenAPI 3.1 (`GET /api/openapi.json`), and `GET /llms.txt`. |
| `src/worker.ts` | HTTP router, security headers, rate limiting, and dependency-injectable `handle(req, env, options)`. |
| `web/app.ts`, `index.html`, `public/style.css` | Zero-framework frontend (public booking form, self-service cancel tab, Bearer-authenticated admin ledger). |
| `supabase/migrations/*.sql` | PostgreSQL schema, GiST exclusion constraint, advisory lock, RLS, and `SECURITY DEFINER` RPCs. |
| `scripts/demo.ts` & `scripts/local-db.ts` | Zero-cloud local server using in-memory PGlite + Vite bundler for `web/app.ts`. |

## Non-Negotiable Invariants

1. **Never edit applied migrations.** Always create a new timestamped SQL file in `supabase/migrations/`.
2. **Never weaken DB concurrency or privilege boundaries.**
   - Double-booking prevention MUST stay enforced by Postgres GiST exclusion (`clinic_no_overlap`) + `pg_advisory_xact_lock`.
   - Keep `ALTER TABLE public.clinic_bookings ENABLE ROW LEVEL SECURITY` and `REVOKE ALL` on `public.clinic_bookings` from `public, anon, authenticated, service_role`. All access goes through `SECURITY DEFINER SET search_path = ''` RPCs granted only to `service_role`.
3. **Zero PII in public availability/slot paths.**
   - `clinic_busy_slots` (and the older `clinic_busy_range`) must return ONLY `(date, start_time, end_time)`. Never include `customer_name`, `customer_contact`, `notes`, `code`, `id`, or `cancel_token_hash`.
   - Never return `cancel_token_hash` or `workspace_id` in any HTTP or MCP response.
4. **Server-authoritative pricing and duration.**
   - Never trust client-supplied `price`, `end`, or `serviceName`. Always verify `quote` in `src/booking.ts` before writing to DB.
5. **Keep REST and MCP behavior identical.**
   - Both REST routes (`src/worker.ts`) and MCP tools (`src/mcp.ts`) MUST invoke the same `BookingServiceActions` layer so auth, rate limits, idempotency, and webhooks never diverge.
6. **Never log secrets or PII.**
   - Only log safe diagnostic metadata (`operation`, `httpStatus`, `pgCode`, `code`, `path`, `errorName`) via `src/logger.ts`.
7. **Inject config in tests; never mutate imported `clinic.json`.**
   - Pass `{ config }` or `{ getConfig }` to `handle()` / `createDemo()`.
8. **Cover every outbound `fetch` in `tests/workerd.test.ts`.**
   - Node.js accepts options that the Workers runtime rejects (e.g. `redirect: 'error'`), so Node-only tests can pass while production fails.
9. **Return lists that can exceed 1,000 rows as one JSON row.**
   - Supabase drops rows beyond `max_rows` without an error. Follow `clinic_busy_slots`, which returns the count and a JSON array.
10. **Keep the previous Worker working after a migration.**
    - Migrations are applied before the Worker is deployed. Give new RPC parameters a default.

## Common Customization Recipes

- **Add a service, holiday, or Saturday half-day**: Edit `clinic.json` (validated against `clinic.schema.json`), then run `npm run check`.
- **Add a new `clinic.json` setting**: Unknown setting names are rejected at startup, so add it to `Clinic` in `src/shared/types.ts`, `CLINIC_KEYS` in `src/booking.ts`, and `clinic.schema.json`. Tests and the type checker catch any that drift apart.
- **Add a new booking rule** (e.g., max bookings per customer, cancellation cutoff hours):
  1. Add unit tests (allow + reject cases) in `tests/booking.test.ts` first.
  2. Implement in `src/booking.ts` (and SQL RPC if enforced at write/cancel time).
  3. Expose any new error code in `src/errors.ts`, `src/openapi.ts`, and `docs/ai-agents.md`.
- **Add a public API route**: Also add its path to `CORS_PATHS` in `src/worker.ts` so sites in `ALLOWED_ORIGINS` can call it. Never add `/api/admin/*`.
- **Add multi-staff / multi-room support**: Add a `resource_id` column and include it in the GiST exclusion constraint in a new SQL migration, update `clinic.schema.json` + `src/booking.ts`, and extend `src/supabase.ts` + `src/mcp.ts`.
- **Connect email / LINE / Slack notifications**: Point `WEBHOOK_URL` + `WEBHOOK_SECRET` at your notification Worker or automation endpoint, and verify `X-Clinic-Signature` (`sha256=<hex>`).

## Verification Commands

Run all checks locally (no cloud account required):

```bash
npm run check         # lint (Biome) + typecheck (4 tsconfigs) + tests (PGlite) + cf build + deploy dry-run
npm run test:browser  # headless Chrome E2E flow against local PGlite demo
npm run demo          # start local interactive server + MCP + OpenAPI on http://127.0.0.1:5173
```

If you change `cloudflare.config.ts`, re-run `npm run build` and `npm run deploy:check` to verify bindings.
