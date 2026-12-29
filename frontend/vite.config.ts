import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const server = {
  host: '127.0.0.1',
  port: 5187,
  strictPort: true,
  proxy: { '/api': { target: 'http://127.0.0.1:8731', changeOrigin: false } },
}
export default defineConfig({ plugins: [react()], server, preview: server })
