import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [cloudflare({ inspectorPort: false })],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    fs: {
      deny: [
        '.env',
        '.env.*',
        '**/.dev.vars*',
        '**/.git/**',
        '**/.cloudflare/**',
        '**/*.{crt,pem,key}',
        '**/worker.txt',
        '**/seat*.txt',
        '**/workshop-secrets.json',
        '**/worker-secrets.json',
      ],
    },
  },
})
