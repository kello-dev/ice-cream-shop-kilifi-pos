import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';

describe('Static Assets, SPA Fallback, Cache Headers & Service Worker', () => {
  const clientDistDir = path.resolve(process.cwd(), '../client/dist');
  const swPath = path.resolve(process.cwd(), '../client/public/sw.js');

  it('returns 404 for missing CSS/JS/image assets, 200 with immutable cache for valid assets, and no-cache SPA HTML for routes', async () => {
    const app = createApp();

    // Missing hashed CSS must return 404, NOT index.html (text/html)
    const missingCss = await request(app).get('/assets/index-NONEXISTENT999.css');
    expect(missingCss.status).toBe(404);
    expect(missingCss.headers['content-type']).not.toContain('text/html');

    // Missing JS chunk must return 404, NOT index.html
    const missingJs = await request(app).get('/assets/PurchasesPage-STALE999.js');
    expect(missingJs.status).toBe(404);
    expect(missingJs.headers['content-type']).not.toContain('text/html');

    // Missing image must return 404
    const missingImg = await request(app).get('/images/products/missing-product.png');
    expect(missingImg.status).toBe(404);

    // Valid current CSS & JS from client/dist/sw-precache-manifest.json
    if (fs.existsSync(path.join(clientDistDir, 'sw-precache-manifest.json'))) {
      const manifest: string[] = JSON.parse(
        fs.readFileSync(path.join(clientDistDir, 'sw-precache-manifest.json'), 'utf8')
      );
      const cssPath = manifest.find((f) => f.endsWith('.css'));
      const jsPath = manifest.find((f) => f.endsWith('.js'));
      expect(cssPath).toBeTruthy();
      expect(jsPath).toBeTruthy();

      const validCss = await request(app).get(cssPath!);
      expect(validCss.status).toBe(200);
      expect(validCss.headers['content-type']).toContain('text/css');
      expect(validCss.headers['cache-control']).toBe('public, max-age=31536000, immutable');

      const validJs = await request(app).get(jsPath!);
      expect(validJs.status).toBe(200);
      expect(validJs.headers['content-type']).toContain('javascript');
      expect(validJs.headers['cache-control']).toBe('public, max-age=31536000, immutable');

      // Normal frontend routes return SPA index.html with no-cache revalidation
      for (const route of ['/', '/purchases', '/catalog']) {
        const spaRes = await request(app).get(route);
        expect(spaRes.status).toBe(200);
        expect(spaRes.headers['content-type']).toContain('text/html');
        expect(spaRes.headers['cache-control']).toContain('no-cache');
      }

      // Service worker must not be aggressively cached
      const swRes = await request(app).get('/sw.js');
      expect(swRes.status).toBe(200);
      expect(swRes.headers['cache-control']).toBe('no-cache, no-store, must-revalidate');
    }

    // API routes remain unaffected
    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe('ok');
  });

  it('Service Worker deletes old caches on activate and refuses to cache text/html responses for static assets', async () => {
    const swSource = fs.readFileSync(swPath, 'utf8');
    const listeners: Record<string, (e: any) => void> = {};
    const deletedCaches: string[] = [];
    const putCalls: Array<{ url: string; contentType: string }> = [];

    const mockCache = {
      addAll: async () => {},
      put: async (req: any, res: any) => {
        putCalls.push({
          url: typeof req === 'string' ? req : req.url,
          contentType: res.headers.get('content-type') || '',
        });
      },
    };

    let cacheKeys = ['kilifi-pos-v8', 'kilifi-pos-v9'];
    let openClients: Array<{ id: string }> = [{ id: 'tab-1' }];

    const sandbox: any = {
      URL,
      AbortController,
      Response: class {
        body: string;
        status: number;
        headers: Map<string, string>;
        constructor(body: string, init: any) {
          this.body = body;
          this.status = init?.status ?? 200;
          this.headers = new Map(Object.entries(init?.headers || {}));
        }
      },
      setTimeout,
      clearTimeout,
      caches: {
        keys: async () => cacheKeys,
        delete: async (k: string) => {
          deletedCaches.push(k);
          return true;
        },
        open: async () => mockCache,
        match: async () => undefined,
      },
      fetch: async () => ({
        ok: true,
        status: 200,
        type: 'basic',
        headers: new Map([['content-type', 'text/html; charset=UTF-8']]),
        clone() {
          return this;
        },
      }),
      self: {
        location: { origin: 'https://pos.example.com' },
        addEventListener: (type: string, fn: (e: any) => void) => {
          listeners[type] = fn;
        },
        skipWaiting: () => {},
        clients: {
          matchAll: async () => openClients,
          claim: async () => {},
        },
      },
    };

    vm.runInNewContext(swSource, sandbox);

    const runActivate = async () => {
      let p: Promise<any> = Promise.resolve();
      listeners.activate({
        waitUntil: (promise: Promise<any>) => {
          p = promise;
        },
      });
      await p;
    };

    // 1a. Active tab open -> never delete any kilifi-pos-* cache
    await runActivate();
    expect(deletedCaches).toEqual([]);

    // 1b. No open tabs with only 1 prior cache -> keep kilifi-pos-v8 and kilifi-pos-v9
    openClients = [];
    await runActivate();
    expect(deletedCaches).toEqual([]);

    // 1c. No open tabs with multiple prior caches -> delete only older ones, keep most recent prior + current
    cacheKeys = ['kilifi-pos-v6', 'kilifi-pos-v7', 'kilifi-pos-v8', 'kilifi-pos-v9'];
    await runActivate();
    expect(deletedCaches).toEqual(['kilifi-pos-v6', 'kilifi-pos-v7']);

    // 2. Fetch for /assets/stale.css returning text/html must NOT be cached
    let fetchPromise: Promise<any> = Promise.resolve();
    listeners.fetch({
      request: {
        url: 'https://pos.example.com/assets/stale.css',
        method: 'GET',
        mode: 'no-cors',
      },
      respondWith: (p: Promise<any>) => {
        fetchPromise = p;
      },
    });
    await fetchPromise;
    expect(putCalls).toHaveLength(0);
  });
});
