import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `npm run dev:web` serves the dashboard with hot reload and proxies the API to a faro server
// started with `npm run dev` (FARO_DEV_API overrides its address).
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: true },
  server: {
    proxy: { '/api': { target: process.env.FARO_DEV_API ?? 'http://localhost:3000' } },
  },
});
