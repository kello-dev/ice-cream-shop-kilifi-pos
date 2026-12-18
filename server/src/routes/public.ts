import { createHash } from 'node:crypto';
import { Router } from 'express';
import { getDb } from '../db/pool.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { validateImageUrlValue } from '../utils/imageValidation.js';

export const publicRouter = Router();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATA_IMAGE_REGEX = /^data:image\/(jpeg|jpg|png|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/i;

const publicMenuRateLimiter = createRateLimiter({
  windowMs: 60_000,
  maxAttempts: 120,
  message: 'Too many menu requests. Please try again in a moment.',
});

const publicImageRateLimiter = createRateLimiter({
  windowMs: 60_000,
  maxAttempts: 600,
  message: 'Too many image requests. Please try again in a moment.',
});

function computeImageVersionHash(dataUri: string): string {
  return createHash('sha256').update(dataUri).digest('hex').slice(0, 12);
}

function parseSafeDataImage(raw: string): { contentType: string; buffer: Buffer; version: string } | null {
  const trimmed = raw.trim();
  if (!validateImageUrlValue(trimmed).valid) return null;
  const match = DATA_IMAGE_REGEX.exec(trimmed);
  if (!match) return null;
  const subtype = match[1].toLowerCase();
  const contentType = subtype === 'jpg' ? 'image/jpeg' : `image/${subtype}`;
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0) return null;
  return {
    contentType,
    buffer,
    version: computeImageVersionHash(trimmed),
  };
}

publicRouter.get('/menu', publicMenuRateLimiter, async (_req, res, next) => {
  try {
    const db = getDb();
    const categoriesRes = await db.query<{
      id: string;
      name: string;
      description: string | null;
      has_toppings_option: boolean;
      requires_flavour: boolean;
      sort_order: number;
    }>(
      `SELECT id, name, description, has_toppings_option, requires_flavour, sort_order
       FROM categories
       ORDER BY sort_order ASC, name ASC`
    );

    const flavoursRes = await db.query<{ id: string; name: string }>(
      `SELECT id, name
       FROM flavours
       WHERE is_active = TRUE
       ORDER BY name ASC`
    );

    const productsRes = await db.query<{
      id: string;
      category_id: string;
      flavour_id: string | null;
      name: string;
      description: string | null;
      image_url: string | null;
      base_price: string;
      toppings_price: string | null;
      plain_enabled?: boolean;
      toppings_enabled?: boolean;
      stock_units: number;
      category_name: string;
      has_toppings_option: boolean;
      requires_flavour: boolean;
      flavour_name: string | null;
    }>(
      `SELECT p.id, p.category_id, p.flavour_id, p.name, p.description, p.image_url,
              p.base_price, p.toppings_price, p.plain_enabled, p.toppings_enabled,
              p.stock_units,
              c.name AS category_name, c.has_toppings_option, c.requires_flavour,
              f.name AS flavour_name
       FROM products p
       JOIN categories c ON c.id = p.category_id
       LEFT JOIN flavours f ON f.id = p.flavour_id
       WHERE p.is_active = TRUE
       ORDER BY c.sort_order ASC, p.name ASC`
    );

    const categories = categoriesRes.rows.map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description ?? null,
      has_toppings_option: Boolean(c.has_toppings_option),
      requires_flavour: Boolean(c.requires_flavour),
      sort_order: Number(c.sort_order ?? 0),
    }));

    const flavours = flavoursRes.rows.map((f) => ({
      id: f.id,
      name: f.name,
    }));

    const products = productsRes.rows.map((p) => {
      const rawImage = typeof p.image_url === 'string' && p.image_url.trim() ? p.image_url.trim() : null;
      const isValidImage = Boolean(rawImage && validateImageUrlValue(rawImage).valid);
      let safeImageUrl: string | null = null;
      if (isValidImage && rawImage) {
        if (rawImage.toLowerCase().startsWith('data:image/')) {
          const version = computeImageVersionHash(rawImage);
          safeImageUrl = `/api/public/products/${p.id}/image?v=${version}`;
        } else {
          safeImageUrl = rawImage;
        }
      }

      return {
        id: p.id,
        name: p.name,
        description: p.description ?? null,
        image_url: safeImageUrl,
        category_id: p.category_id,
        category_name: p.category_name,
        has_toppings_option: Boolean(p.has_toppings_option),
        requires_flavour: Boolean(p.requires_flavour),
        flavour_id: p.flavour_id ?? null,
        flavour_name: p.flavour_name ?? null,
        base_price: Number(p.base_price),
        toppings_price: p.toppings_price !== null ? Number(p.toppings_price) : null,
        plain_enabled: p.plain_enabled !== undefined ? Boolean(p.plain_enabled) : true,
        toppings_enabled:
          p.toppings_enabled !== undefined
            ? Boolean(p.toppings_enabled)
            : Boolean(p.has_toppings_option && p.toppings_price !== null),
        in_stock: Number(p.stock_units) > 0,
      };
    });

    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({
      categories,
      flavours,
      products,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

publicRouter.get('/products/:id/image', publicImageRateLimiter, async (req, res, next) => {
  try {
    const productId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!UUID_REGEX.test(productId)) {
      res.status(404).json({ error: 'Product image not found' });
      return;
    }

    const db = getDb();
    const result = await db.query<{ image_url: string | null }>(
      `SELECT image_url
       FROM products
       WHERE id = $1 AND is_active = TRUE
       LIMIT 1`,
      [productId]
    );

    const rawImage = result.rows[0]?.image_url;
    if (!rawImage || typeof rawImage !== 'string') {
      res.status(404).json({ error: 'Product image not found' });
      return;
    }

    const parsed = parseSafeDataImage(rawImage);
    if (!parsed) {
      res.status(404).json({ error: 'Product image not found' });
      return;
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', parsed.contentType);
    if (parsed.contentType === 'image/svg+xml') {
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    }
    res.setHeader('ETag', `"img-${parsed.version}"`);

    const requestedVersion = typeof req.query.v === 'string' ? req.query.v.trim() : '';
    if (requestedVersion && requestedVersion === parsed.version) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=300');
    }

    res.send(parsed.buffer);
  } catch (err) {
    next(err);
  }
});
