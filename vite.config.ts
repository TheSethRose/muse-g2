import { defineConfig } from 'vite'

export default defineConfig({
  // strictPort: a QR sideload names one port, so the dev server must fail instead of moving.
  server: { host: true, port: 5173, strictPort: true },
  build: { target: 'esnext' },
})
