import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Static assets bundled into Tauri. Development and release use native IPC.
export default defineConfig({
  plugins: [react()],
  build: { target: ['es2021', 'safari15'] },
})
