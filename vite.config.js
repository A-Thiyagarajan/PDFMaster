import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { copyFileSync } from 'node:fs';
import path from 'node:path';

function splitVendor(id) {
  if (!id.includes('node_modules')) return;
  if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) return 'react-vendor';
  if (id.includes('/react-router')) return 'router-vendor';
  if (id.includes('/pdf-lib/')) return 'pdf-lib-vendor';
  if (id.includes('/jszip/')) return 'zip-vendor';
  if (id.includes('/lucide-react/')) return 'icons-vendor';
}
const repository = process.env.GITHUB_REPOSITORY?.split('/')[1];
const isPagesBuild = process.env.GITHUB_ACTIONS === 'true';
if (isPagesBuild && !process.env.VITE_API_BASE_URL) throw new Error('Set the GitHub Actions variable VITE_API_BASE_URL to the deployed Node API /api URL.');
const base = isPagesBuild && repository ? `/${repository}/` : '/';
const spa404 = { name: 'github-pages-spa-fallback', closeBundle() { copyFileSync(path.resolve('dist/index.html'), path.resolve('dist/404.html')); } };
export default defineConfig({
  base,
  plugins: [react(), spa404],
  server: { proxy: { '/api': process.env.PDFMASTER_API_TARGET || 'http://localhost:5000' } },
  worker: { format: 'es', rollupOptions: { output: { manualChunks: splitVendor } } },
  build: { rollupOptions: { output: { manualChunks: splitVendor } } }
});
