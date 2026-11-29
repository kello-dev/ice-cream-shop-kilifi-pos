import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/** Generates dist/sw-precache-manifest.json with all built JS/CSS chunks so sw.js caches every route offline. */
function swPrecacheManifestPlugin(): Plugin {
  return {
    name: 'sw-precache-manifest',
    closeBundle() {
      const distAssetsDir = path.resolve(__dirname, 'dist/assets');
      if (!fs.existsSync(distAssetsDir)) return;
      const files = fs
        .readdirSync(distAssetsDir)
        .filter((f) => f.endsWith('.js') || f.endsWith('.css'))
        .map((f) => `/assets/${f}`);
      fs.writeFileSync(
        path.resolve(__dirname, 'dist/sw-precache-manifest.json'),
        JSON.stringify(files, null, 2)
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), swPrecacheManifestPlugin()],
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom', 'react-router-dom'],
          'vendor-ui': ['lucide-react', 'idb'],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
    },
  },
  preview: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
    },
  },
});
