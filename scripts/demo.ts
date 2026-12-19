// 手元で1席分の予約を体験する。外部の認証情報や .dev.vars は使用しない。
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { fileURLToPath, URL } from 'node:url'
import ts from 'typescript'
import { credentialMessage, type Workshop } from '../src/access.ts'
import { handle } from '../src/worker.ts'
import { createDatabase, localRpc } from './local-db.ts'

export function browserScript(source: string) {
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText
}

export async function createDemo() {
  const read = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
  const assets = new Map<string, [string, string]>([
    ['/', ['text/html', read('index.html')]],
    ['/web/app.ts', ['text/javascript', browserScript(read('web/app.ts'))]],
    ['/style.css', ['text/css', read('public/style.css')]],
    ['/mark.svg', ['image/svg+xml', read('public/mark.svg')]],
    ['/hills.svg', ['image/svg+xml', read('public/hills.svg')]],
  ])
  const workshop: Workshop = {
    key: randomBytes(32).toString('hex'), seats: 1, disabled: [],
    expiresAt: new Date(Date.now() + 24 * 3600000).toISOString(),
  }
  const pass = createHmac('sha256', workshop.key)
    .update(credentialMessage('seat001', workshop.expiresAt)).digest('base64url')
  const allow = { limit: async () => ({success:true}) }
  const env = {
    WORKSHOP_ACCESS: JSON.stringify(workshop),
    SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
    SUPABASE_SECRET_KEY: 'sb_secret_local_demo',
    AUTH_LIMIT: allow, READ_LIMIT: allow, WRITE_LIMIT: allow,
    ASSETS: { async fetch(req: Request) {
      const asset = assets.get(new URL(req.url).pathname)
      if (!asset) return new Response(null, {status:404})
      return new Response(req.method === 'HEAD' ? null : asset[1], {
        headers: {'Content-Type':asset[0] + '; charset=utf-8'},
      })
    }},
  }
  const pg = await createDatabase()
  await pg.exec('set role service_role')
  const rpc = localRpc(pg)
  return {
    async fetch(req: Request) {
      req.headers.set('Authorization', 'Basic ' + btoa('seat001:' + pass))
      return handle(req, env, rpc)
    },
    close: () => pg.close(),
  }
}

// 接続先はループバックに限定。画面に必要なファイルだけを配信する。
export async function listen(serve: (req: Request) => Promise<Response>, port = 0) {
  const server = createServer(async (incoming, outgoing) => {
    try {
      const method = incoming.method
      const path = incoming.url ?? '/'
      if (incoming.headers.host !== host || !path.startsWith('/') ||
          (method !== 'POST' && method !== 'GET' && method !== 'HEAD')) {
        outgoing.writeHead(400).end()
        return
      }
      const headers = new Headers()
      for (const key of ['origin', 'content-type', 'x-clinic-demo']) {
        const value = incoming.headers[key]
        if (typeof value === 'string') headers.set(key, value)
      }
      const chunks: Buffer[] = []
      let length = 0
      for await (const chunk of incoming) {
        if (!Buffer.isBuffer(chunk) || (length += chunk.length) > 2048) {
          outgoing.writeHead(413).end()
          return
        }
        chunks.push(chunk)
      }
      const body = method === 'POST' ? new Uint8Array(Buffer.concat(chunks)) : undefined
      const response = await serve(new Request(origin + path, {method, headers, body}))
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
  const host = '127.0.0.1:' + address.port
  const origin = 'http://' + host
  return {
    origin,
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const demo = await createDemo()
  const server = await listen(demo.fetch, 5173)
  console.log('ローカル体験版  ' + server.origin + '/')
  console.log('このPCで使う練習用の1席です。Ctrl+C で終了すると予約が消えます。')
  process.once('SIGINT', async () => {
    server.close()
    await demo.close()
  })
}
