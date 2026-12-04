import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      '/ws': {
        target: 'ws://127.0.0.1:8080',
        ws: true,
      },
      '/healthz': 'http://127.0.0.1:8080',
    },
  },
  build: {
    target: 'es2022',
    outDir: '../server/internal/web/dist',
    emptyOutDir: true,
  },
})
