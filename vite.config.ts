import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 固定 8765 端口，与复现附件 README 中的静态托管端口一致。
export default defineConfig({
  plugins: [react()],
  base: './',
  server: {
    host: '127.0.0.1',
    port: 8765,
    strictPort: false,
  },
  preview: {
    host: '127.0.0.1',
    port: 8765,
    strictPort: true,
  },
  build: {
    target: 'esnext',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
  },
});
