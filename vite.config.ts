import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dev server proxies /api/coingecko to the local key-proxy (server/proxy.mjs)
// so the CoinGecko Analyst key never ships in the client bundle.
export default defineConfig({
  // Relative base so the static build works under GitHub Pages (/profitguard/)
  // and any other subpath without rebuilds.
  base: './',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api/coingecko': {
        target: 'http://localhost:8787',
        changeOrigin: true,
      },
    },
  },
  preview: {
    port: 4173,
    proxy: {
      '/api/coingecko': {
        target: 'http://localhost:8787',
        changeOrigin: true,
      },
    },
  },
});
