import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `vite dev` proxies the API to a running `agent-observer serve --no-open` (127.0.0.1 only).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { conditions: ['source'] },
  server: {
    host: '127.0.0.1',
    proxy: { '/api': 'http://127.0.0.1:3090' },
  },
  build: { outDir: 'dist', sourcemap: true },
});
