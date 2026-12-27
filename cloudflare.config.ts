import { bindings, defineConfig, type InferEnv } from 'cf/config'

const config = defineConfig({
  worker: {
    name: 'clinic-booking-kit',
    entrypoint: './src/worker.ts',
    compatibilityDate: '2026-12-20',
    assets: { runWorkerFirst: true },
    // Tip: Place the Worker near your Supabase region in production, e.g.:
    // placement: { mode: 'targeted', region: 'aws:ap-northeast-1' },
    // or placement: { mode: 'smart' },
    env: {
      ASSETS: bindings.assets(),
      SUPABASE_URL: bindings.secret(),
      SUPABASE_SECRET_KEY: bindings.secret(),
      // Production starter mode: Bearer token for admin endpoints (/api/admin/* & admin MCP tools).
      ADMIN_API_TOKEN: bindings.secret(),
      // Optional opt-in workshop mode: JSON config produced by `npm run seats`.
      WORKSHOP_ACCESS: bindings.secret(),
      // Optional webhook notification target & HMAC-SHA256 signing secret.
      WEBHOOK_URL: bindings.secret(),
      WEBHOOK_SECRET: bindings.secret(),
      // Plain settings: edit the values here. `.dev.vars` does not override them.
      // 'public' | 'workshop', custom tenant UUID, CORS origins, iframe embed origins.
      AUTH_MODE: bindings.text(''),
      DEFAULT_WORKSPACE_ID: bindings.text(''),
      ALLOWED_ORIGINS: bindings.text(''),
      ALLOWED_FRAME_ANCESTORS: bindings.text(''),
      // Rate limit namespaces are Cloudflare account-scoped numeric IDs.
      AUTH_LIMIT: bindings.rateLimit({ namespace: '61031', simple: { limit: 60, period: 60 } }),
      READ_LIMIT: bindings.rateLimit({ namespace: '61032', simple: { limit: 120, period: 60 } }),
      WRITE_LIMIT: bindings.rateLimit({ namespace: '61033', simple: { limit: 20, period: 60 } }),
    },
    observability: {
      enabled: true,
      redactQueryString: true,
      traces: { enabled: true, headSamplingRate: 0.1 },
    },
  },
})

export type Env = InferEnv<typeof config.worker>
export default config
