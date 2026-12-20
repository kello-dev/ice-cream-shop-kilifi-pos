import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { env } from './config/env.js';
import { authRouter } from './routes/auth.js';
import { usersRouter } from './routes/users.js';
import { catalogRouter } from './routes/catalog.js';
import { salesRouter } from './routes/sales.js';
import { paymentsRouter } from './routes/payments.js';
import { reportsRouter } from './routes/reports.js';
import { syncRouter } from './routes/sync.js';
import { settingsRouter } from './routes/settings.js';
import { ingredientsRouter } from './routes/ingredients.js';
import { recipesRouter } from './routes/recipes.js';
import { purchasesRouter } from './routes/purchases.js';
import { shiftsRouter } from './routes/shifts.js';
import { ordersRouter } from './routes/orders.js';
import { expendituresRouter } from './routes/expenditures.js';
import { dataManagementRouter } from './routes/dataManagement.js';
import { hybridRouter } from './routes/hybrid.js';
import { publicRouter } from './routes/public.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  const isHybridLocal = process.env.HYBRID_LOCAL_MODE === 'true' || env.hybridLocalMode;

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: isHybridLocal
            ? ["'self'", "'unsafe-inline'"]
            : ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: isHybridLocal ? ["'self'", 'data:'] : ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: isHybridLocal
            ? ["'self'"]
            : ["'self'", 'https://api.paystack.co'],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
    })
  );
  if (env.nodeEnv === 'production' && !env.hybridLocalMode && process.env.HYBRID_LOCAL_MODE !== 'true') {
    app.use((req, res, next) => {
      const forwardedProto = req.headers['x-forwarded-proto'];
      if (forwardedProto === 'http' && req.headers.host) {
        res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
        return;
      }
      next();
    });
  }
  app.use(
    cors(
      env.corsOrigin === '*'
        ? { origin: '*', credentials: false }
        : {
            origin: env.corsOrigin.split(',').map((s) => s.trim()),
            credentials: true,
          }
    )
  );
  app.use(
    express.json({
      limit: '2mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'Ice Cream Shop Kilifi POS API',
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/auth', authRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/catalog', catalogRouter);
  app.use('/api/sales', salesRouter);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/reports', reportsRouter);
  app.use('/api/sync', syncRouter);
  app.use('/api/settings', settingsRouter);
  app.use('/api/ingredients', ingredientsRouter);
  app.use('/api/recipes', recipesRouter);
  app.use('/api/purchases', purchasesRouter);
  app.use('/api/shifts', shiftsRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/expenditures', expendituresRouter);
  app.use('/api/data-management', dataManagementRouter);
  app.use('/api/hybrid', hybridRouter);
  app.use('/api/public', publicRouter);

  // Serve built frontend in single-container or desktop production if available
  const customClientDist = process.env.CLIENT_DIST_DIR?.trim() || env.clientDistDir;
  const clientDist =
    customClientDist && fs.existsSync(customClientDist)
      ? customClientDist
      : path.resolve(__dirname, '../../client/dist');
  if (fs.existsSync(clientDist)) {
    app.use(
      express.static(clientDist, {
        etag: true,
        setHeaders(res, filePath) {
          if (
            filePath.endsWith('sw.js') ||
            filePath.endsWith('sw-precache-manifest.json') ||
            filePath.endsWith('version.json')
          ) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          } else if (filePath.endsWith('index.html') || filePath.endsWith('manifest.webmanifest')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (filePath.includes(`${path.sep}images${path.sep}`) || filePath.includes(`${path.sep}icons${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=604800');
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
          }
        },
      })
    );
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      if (
        req.path.startsWith('/assets/') ||
        req.path.startsWith('/images/') ||
        req.path.startsWith('/icons/') ||
        /\.(css|js|mjs|map|json|svg|png|jpe?g|webp|ico|woff2?|webmanifest)$/i.test(req.path)
      ) {
        res.status(404).type('text/plain').send('Asset not found');
        return;
      }
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('Unhandled API error:', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
