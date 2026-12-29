// Local zero-cloud demo server backed by in-memory PGlite.
// Supports public booking UI, self-service cancel, Admin Ledger UI, REST API, OpenAPI, and MCP.
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, relative, resolve } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import ts from 'typescript'
import { build as viteBuild } from 'vite'
import { handle, type WorkerBindings } from '../src/worker.ts'
import { createDatabase, localRpc } from './local-db.ts'

const ROOT_DIR = fileURLToPath(new URL('../', import.meta.url))
const PUBLIC_DIR = resolve(ROOT_DIR, 'public')

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
}

export function browserScript(source: string): string {
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText
}

export async function bundleBrowserEntry(entryPath: string): Promise<string> {
  const result = await viteBuild({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      target: 'es2022',
      lib: {
        entry: entryPath,
        formats: ['es'],
        fileName: 'app',
      },
    },
  })
  const outputs = Array.isArray(result) ? result : [result]
  for (const item of outputs) {
    if ('output' in item) {
      const chunk = item.output.find((o) => o.type === 'chunk')
      if (chunk && 'code' in chunk) return chunk.code
    }
  }
  throw new Error('フロントエンドのスクリプトをバンドルできませんでした。')
}

function readSafePublicFile(pathname: string): { body: Buffer; contentType: string } | null {
  if (!pathname.startsWith('/') || pathname.includes('\0')) return null
  const stripped = pathname.slice(1)
  if (!stripped) return null
  const target = resolve(PUBLIC_DIR, stripped)
  const rel = relative(PUBLIC_DIR, target)
  if (rel.startsWith('..') || resolve(PUBLIC_DIR, rel) !== target) return null
  if (!existsSync(target) || !statSync(target).isFile()) return null
  const contentType = MIME_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream'
  return { body: readFileSync(target), contentType }
}

export type DemoOptions = {
  adminToken?: string
  config?: unknown
  getConfig?: () => unknown
  now?: () => Date
  webhookUrl?: string
  webhookSecret?: string
  allowedOrigins?: string
}

export async function createDemo(options: DemoOptions = {}) {
  const indexHtml = readFileSync(resolve(ROOT_DIR, 'index.html'), 'utf8')
  const appJs = await bundleBrowserEntry(resolve(ROOT_DIR, 'web/app.ts'))
  const adminToken =
    options.adminToken ?? process.env.DEMO_ADMIN_TOKEN ?? randomBytes(18).toString('base64url')
  const allow = { limit: async () => ({ success: true }) }
  const env: WorkerBindings = {
    AUTH_MODE: 'public',
    ADMIN_API_TOKEN: adminToken,
    SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
    SUPABASE_SECRET_KEY: 'sb_secret_local_demo_0000000000',
    WEBHOOK_URL: options.webhookUrl,
    WEBHOOK_SECRET: options.webhookSecret,
    ALLOWED_ORIGINS: options.allowedOrigins,
    AUTH_LIMIT: allow,
    READ_LIMIT: allow,
    WRITE_LIMIT: allow,
    ASSETS: {
      async fetch(req: Request) {
        const pathname = new URL(req.url).pathname
        if (pathname === '/' || pathname === '/index.html') {
          return new Response(req.method === 'HEAD' ? null : indexHtml, {
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        }
        if (pathname === '/web/app.ts') {
          return new Response(req.method === 'HEAD' ? null : appJs, {
            headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
          })
        }
        const file = readSafePublicFile(pathname)
        if (!file) return new Response(null, { status: 404 })
        return new Response(req.method === 'HEAD' ? null : new Uint8Array(file.body), {
          headers: { 'Content-Type': file.contentType },
        })
      },
    },
  }

  const pg = await createDatabase()
  await pg.exec('set role service_role')
  const rpc = localRpc(pg)

  return {
    adminToken,
    async fetch(req: Request) {
      return handle(req, env, {
        send: rpc,
        now: options.now,
        config: options.getConfig ? options.getConfig() : options.config,
      })
    },
    close: () => pg.close(),
  }
}

const FORWARDED_HEADERS = [
  'origin',
  'content-type',
  'authorization',
  'idempotency-key',
  'x-clinic-request',
  'x-clinic-demo',
  'accept',
  'access-control-request-method',
  'access-control-request-headers',
] as const

const SERVED_METHODS = new Set(['GET', 'HEAD', 'POST', 'OPTIONS'])

// Loopback-only HTTP server for local preview and automated testing.
export async function listen(serve: (req: Request) => Promise<Response>, port = 0) {
  let host = ''
  let origin = ''
  const server = createServer(async (incoming, outgoing) => {
    try {
      const method = incoming.method ?? ''
      const path = incoming.url ?? '/'
      if (incoming.headers.host !== host || !path.startsWith('/') || !SERVED_METHODS.has(method)) {
        outgoing.writeHead(400).end()
        return
      }
      const headers = new Headers()
      for (const key of FORWARDED_HEADERS) {
        const value = incoming.headers[key]
        if (typeof value === 'string') headers.set(key, value)
      }
      const chunks: Buffer[] = []
      let length = 0
      for await (const chunk of incoming) {
        if (!Buffer.isBuffer(chunk)) {
          outgoing.writeHead(413).end()
          return
        }
        length += chunk.length
        if (length > 4096) {
          outgoing.writeHead(413).end()
          return
        }
        chunks.push(chunk)
      }
      const body = method === 'POST' ? new Uint8Array(Buffer.concat(chunks)) : undefined
      const response = await serve(new Request(origin + path, { method, headers, body }))
      outgoing.writeHead(response.status, Object.fromEntries(response.headers))
      outgoing.end(Buffer.from(await response.arrayBuffer()))
    } catch {
      outgoing.writeHead(500).end()
    }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('ローカルサーバーを起動できません。')
  host = `127.0.0.1:${address.port}`
  origin = `http://${host}`
  return {
    origin,
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false
  const actual = resolve(process.argv[1])
  const self = resolve(fileURLToPath(import.meta.url))
  return process.platform === 'win32'
    ? actual.toLowerCase() === self.toLowerCase()
    : actual === self
}

if (isDirectEntry()) {
  const demo = await createDemo()
  const server = await listen(demo.fetch, 5173)
  console.log(`Clinic Booking Kit (local PGlite demo): ${server.origin}/`)
  console.log(`管理台帳: ${server.origin}/#admin`)
  console.log(`Admin Token (管理台帳 / Admin API / MCP): ${demo.adminToken}`)
  console.log(`OpenAPI 3.1: ${server.origin}/api/openapi.json`)
  console.log(`MCP Endpoint: ${server.origin}/api/mcp`)
  console.log(`Agent Guide: ${server.origin}/llms.txt`)
  console.log('Ctrl+C で終了するとメモリ上の予約データは消去されます。')
  process.once('SIGINT', async () => {
    server.close()
    await demo.close()
  })
}
