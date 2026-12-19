import { bindings, defineConfig, type InferEnv } from 'cf/config'

const config = defineConfig({
  worker: {
    name: 'clinic-booking-kit',
    entrypoint: './src/worker.ts',
    compatibilityDate: '2026-12-19',
    assets: { runWorkerFirst: true },
    env: {
      ASSETS: bindings.assets(),
      SUPABASE_URL: bindings.secret(),
      SUPABASE_SECRET_KEY: bindings.secret(),
      WORKSHOP_ACCESS: bindings.secret(),
      AUTH_LIMIT: bindings.rateLimit({ namespace:'61031', simple:{limit:60, period:60} }),
      READ_LIMIT: bindings.rateLimit({ namespace:'61032', simple:{limit:120, period:60} }),
      WRITE_LIMIT: bindings.rateLimit({ namespace:'61033', simple:{limit:20, period:60} }),
    },
    observability: {
      enabled: true, redactQueryString: true,
      traces: { enabled: true, headSamplingRate: 0.1 },
    },
  },
})

export type Env = InferEnv<typeof config.worker>
export default config
