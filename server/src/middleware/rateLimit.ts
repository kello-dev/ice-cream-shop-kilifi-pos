import { NextFunction, Request, Response } from 'express';

interface RateBucket {
  count: number;
  resetAt: number;
}

export function createRateLimiter(options: {
  windowMs: number;
  maxAttempts: number;
  maxBuckets?: number;
  keyGenerator?: (req: Request) => string;
  message?: string;
}) {
  const buckets = new Map<string, RateBucket>();
  const maxBuckets = options.maxBuckets ?? 5000;

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const key = options.keyGenerator
      ? options.keyGenerator(req)
      : req.ip || req.socket.remoteAddress || 'unknown';

    const existing = buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      if (buckets.size >= maxBuckets) {
        for (const [k, v] of buckets.entries()) {
          if (v.resetAt <= now) buckets.delete(k);
        }
        if (buckets.size >= maxBuckets) {
          for (const [k, v] of buckets.entries()) {
            if (v.count <= options.maxAttempts) {
              buckets.delete(k);
              if (buckets.size < maxBuckets) break;
            }
          }
        }
        if (buckets.size >= maxBuckets) {
          const retryAfterSec = Math.max(1, Math.ceil(options.windowMs / 1000));
          res.setHeader('Retry-After', String(retryAfterSec));
          res.status(429).json({
            error: options.message || 'Too many requests. Please wait before trying again.',
          });
          return;
        }
      }
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    existing.count += 1;
    if (existing.count > options.maxAttempts) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: options.message || 'Too many requests. Please wait before trying again.',
      });
      return;
    }

    next();
  };
}
