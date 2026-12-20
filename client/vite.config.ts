import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/** Generates dist/sw-precache-manifest.json and stamps a build-specific cache version into dist/sw.js. */
function swPrecacheManifestPlugin(): Plugin {
  return {
    name: 'sw-precache-manifest',
    closeBundle() {
      const distAssetsDir = path.resolve(__dirname, 'dist/assets');
      if (!fs.existsSync(distAssetsDir)) return;
      const files = fs
        .readdirSync(distAssetsDir)
        .filter((f) => f.endsWith('.js') || f.endsWith('.css'))
        .sort()
        .map((f) => `/assets/${f}`);
      const manifestJson = JSON.stringify(files, null, 2);
      fs.writeFileSync(
        path.resolve(__dirname, 'dist/sw-precache-manifest.json'),
        manifestJson
      );
      const swPath = path.resolve(__dirname, 'dist/sw.js');
      const buildHash = crypto.createHash('sha256').update(manifestJson).digest('hex').slice(0, 12);
      const entryScript = files.find((f) => /^\/assets\/index-[^/]+\.js$/.test(f)) || null;
      fs.writeFileSync(
        path.resolve(__dirname, 'dist/version.json'),
        JSON.stringify(
          {
            version: buildHash,
            entryScript,
            builtAt: new Date().toISOString(),
          },
          null,
          2
        )
      );
      if (fs.existsSync(swPath)) {
        const swContent = fs.readFileSync(swPath, 'utf8').replace(
          /const CACHE_NAME = 'kilifi-pos-[^']+';/,
          `const CACHE_NAME = 'kilifi-pos-${buildHash}';`
        );
        fs.writeFileSync(swPath, swContent);
      }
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
