import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/pool.js';
import { requireAuth, requirePermission, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../utils/audit.js';
import { enqueueSyncOutbox, isHybridLocalEnabled } from '../services/hybridSyncService.js';
import crypto from 'node:crypto';
import {
  parseVersionedProductImageUrl,
  toVersionedProductImageUrl,
  validateImageUrlValue,
} from '../utils/imageValidation.js';
import { parseUuid } from '../utils/validation.js';

export const catalogRouter = Router();

catalogRouter.use(requireAuth);

catalogRouter.get('/', async (req, res, next) => {
  try {
    const isCashier = req.user?.role === 'CASHIER';
    const [categoriesRes, flavoursRes, productsRes, settingsRes] = await Promise.all([
      getDb().query('SELECT * FROM categories ORDER BY sort_order ASC, name ASC'),
      getDb().query('SELECT * FROM flavours ORDER BY name ASC'),
      getDb().query(
        `SELECT p.*, c.name AS category_name, c.has_toppings_option, c.requires_flavour,
                f.name AS flavour_name,
                r.id AS recipe_id,
                rv.cost_per_serving AS recipe_cost_per_serving
         FROM products p
         JOIN categories c ON c.id = p.category_id
         LEFT JOIN flavours f ON f.id = p.flavour_id
         LEFT JOIN recipes r ON r.product_id = p.id AND r.is_active = TRUE
         LEFT JOIN recipe_versions rv ON rv.id = r.active_version_id
         ORDER BY c.sort_order ASC, p.name ASC`
      ),
      getDb().query('SELECT key, value FROM settings'),
    ]);

    const settings: Record<string, unknown> = {};
    for (const row of settingsRes.rows) {
      settings[row.key] = row.value;
    }

    const products = productsRes.rows.map((p) => {
      const isActive = p.is_active !== false;
      return {
        ...p,
        image_url: toVersionedProductImageUrl(p.id, p.image_url, isActive),
        base_price: Number(p.base_price),
        toppings_price: p.toppings_price !== null ? Number(p.toppings_price) : null,
        plain_enabled: p.plain_enabled !== undefined ? Boolean(p.plain_enabled) : true,
        toppings_enabled:
          p.toppings_enabled !== undefined
            ? Boolean(p.toppings_enabled)
            : Boolean(p.has_toppings_option && p.toppings_price !== null),
        scoops_per_packet: Number(p.scoops_per_packet || 1),
        last_purchase_cost: isCashier ? undefined : (p.last_purchase_cost !== null ? Number(p.last_purchase_cost) : 0),
        in_stock: Number(p.stock_units) > 0,
        has_recipe: Boolean(p.recipe_id),
        recipe_cost_per_serving:
          isCashier
            ? null
            : p.recipe_cost_per_serving !== null && p.recipe_cost_per_serving !== undefined
            ? Number(p.recipe_cost_per_serving)
            : null,
      };
    });

    const catalogBody = {
      categories: categoriesRes.rows,
      flavours: flavoursRes.rows,
      products,
      settings,
    };
    const etag = `"cat-${crypto
      .createHash('sha256')
      .update(JSON.stringify(catalogBody))
      .digest('hex')
      .slice(0, 16)}"`;

    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }

    res.json({
      ...catalogBody,
      syncedAt: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

const imageUrlSchema = z
  .string()
  .trim()
  .max(2100000)
  .superRefine((val, ctx) => {
    const check = validateImageUrlValue(val);
    if (!check.valid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: check.error || 'Image must be a valid PNG, JPG, WEBP, or SVG image file',
      });
    }
  })
  .nullable()
  .optional();

const createProductSchema = z.object({
  category_id: z.string().uuid(),
  flavour_id: z.string().uuid().nullable().optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).nullable().optional(),
  image_url: imageUrlSchema,
  base_price: z.number().min(0),
  toppings_price: z.number().min(0).nullable().optional(),
  plain_enabled: z.boolean().optional(),
  toppings_enabled: z.boolean().optional(),
  stock_units: z.number().int().min(0).optional(),
  low_stock_threshold: z.number().int().min(0).optional(),
  is_active: z.boolean().optional(),
});

catalogRouter.post('/products', requirePermission('can_manage_products'), async (req, res, next) => {
  try {
    const parsed = createProductSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid product payload', details: parsed.error.flatten() });
      return;
    }
    const d = parsed.data;
    const plainEnabled = d.plain_enabled ?? true;
    const toppingsPrice = d.toppings_price ?? null;
    const toppingsEnabled = d.toppings_enabled ?? (toppingsPrice !== null);

    if (!plainEnabled && !toppingsEnabled) {
      res.status(400).json({ error: 'At least one selling option (Plain or With Toppings) must be enabled' });
      return;
    }
    if (toppingsEnabled && toppingsPrice === null) {
      res.status(400).json({ error: 'With Toppings price is required when With Toppings is enabled' });
      return;
    }

    const result = await getDb().query(
      `INSERT INTO products (category_id, flavour_id, name, description, image_url, base_price, toppings_price, plain_enabled, toppings_enabled, stock_units, low_stock_threshold, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        d.category_id,
        d.flavour_id ?? null,
        d.name,
        d.description ?? null,
        d.image_url ?? null,
        d.base_price,
        toppingsPrice,
        plainEnabled,
        toppingsEnabled,
        d.stock_units ?? 100,
        d.low_stock_threshold ?? 10,
        d.is_active ?? true,
      ]
    );

    const product = result.rows[0];
    await recordAudit({
      actorId: req.user!.id,
      action: 'PRODUCT_CREATED',
      entityType: 'product',
      entityId: product.id,
      details: { name: product.name, base_price: Number(product.base_price) },
      terminalId: req.terminalId,
    });

    res.status(201).json({
      product: {
        ...product,
        base_price: Number(product.base_price),
        toppings_price: product.toppings_price !== null ? Number(product.toppings_price) : null,
        plain_enabled: Boolean(product.plain_enabled ?? true),
        toppings_enabled: Boolean(product.toppings_enabled ?? false),
      },
    });
  } catch (err: any) {
    if (err?.code === '23505') {
      res.status(409).json({ error: 'Product already exists in this category' });
      return;
    }
    next(err);
  }
});

const updateImageUrlSchema = z
  .string()
  .trim()
  .max(2100000)
  .superRefine((val, ctx) => {
    if (parseVersionedProductImageUrl(val)) return;
    const check = validateImageUrlValue(val);
    if (!check.valid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: check.error || 'Image must be a valid PNG, JPG, WEBP, or SVG image file',
      });
    }
  })
  .nullable()
  .optional();

const updateProductSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  image_url: updateImageUrlSchema,
  base_price: z.number().min(0).optional(),
  toppings_price: z.number().min(0).nullable().optional(),
  plain_enabled: z.boolean().optional(),
  toppings_enabled: z.boolean().optional(),
  stock_units: z.number().int().min(0).optional(),
  low_stock_threshold: z.number().int().min(0).optional(),
  purchase_unit: z.string().trim().min(1).max(32).optional(),
  consumption_unit: z.string().trim().min(1).max(32).optional(),
  scoops_per_packet: z.number().positive().optional(),
  is_active: z.boolean().optional(),
});

catalogRouter.patch('/products/:id', async (req, res, next) => {
  try {
    const parsed = updateProductSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid product update', details: parsed.error.flatten() });
      return;
    }

    const d = parsed.data;
    const isPriceOrMetaChange =
      d.name !== undefined ||
      d.description !== undefined ||
      d.image_url !== undefined ||
      d.base_price !== undefined ||
      d.toppings_price !== undefined ||
      d.plain_enabled !== undefined ||
      d.toppings_enabled !== undefined ||
      d.purchase_unit !== undefined ||
      d.consumption_unit !== undefined ||
      d.scoops_per_packet !== undefined ||
      d.is_active !== undefined;

    const isInventoryChange = d.stock_units !== undefined || d.low_stock_threshold !== undefined;

    if (isPriceOrMetaChange && req.user!.role !== 'ADMIN' && !req.user!.can_manage_products) {
      res.status(403).json({ error: 'Not authorized to edit products or prices' });
      return;
    }
    if (
      isInventoryChange &&
      req.user!.role !== 'ADMIN' &&
      !req.user!.can_manage_inventory &&
      !req.user!.can_manage_products
    ) {
      res.status(403).json({ error: 'Not authorized to manage inventory' });
      return;
    }

    const productId = parseUuid(req.params.id);
    if (!productId) {
      res.status(400).json({ error: 'Invalid product ID' });
      return;
    }

    const updated = await getDb().transaction(async (tx) => {
      const existingRes = await tx.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [productId]);
      const existing = existingRes.rows[0];
      if (!existing) {
        return null;
      }

      const nextToppingsPrice = d.toppings_price === undefined ? existing.toppings_price : d.toppings_price;
      const nextPlainEnabled = d.plain_enabled !== undefined ? d.plain_enabled : Boolean(existing.plain_enabled ?? true);
      const nextToppingsEnabled =
        d.toppings_enabled !== undefined
          ? d.toppings_enabled
          : d.toppings_price !== undefined
          ? nextToppingsPrice !== null
          : Boolean(existing.toppings_enabled ?? false);

      if (!nextPlainEnabled && !nextToppingsEnabled) {
        return { errorStatus: 400 as const, errorMessage: 'At least one selling option (Plain or With Toppings) must be enabled' };
      }
      if (nextToppingsEnabled && (nextToppingsPrice === null || nextToppingsPrice === undefined)) {
        return { errorStatus: 400 as const, errorMessage: 'With Toppings price is required when With Toppings is enabled' };
      }

      const updatedRes = await tx.query(
        `UPDATE products SET
          name = $1,
          description = $2,
          image_url = $3,
          base_price = $4,
          toppings_price = $5,
          plain_enabled = $6,
          toppings_enabled = $7,
          stock_units = $8,
          low_stock_threshold = $9,
          purchase_unit = $10,
          consumption_unit = $11,
          scoops_per_packet = $12,
          is_active = $13,
          updated_at = NOW()
         WHERE id = $14
         RETURNING *`,
        [
          d.name ?? existing.name,
          d.description === undefined ? existing.description : d.description,
          d.image_url === undefined || parseVersionedProductImageUrl(d.image_url)?.productId === productId.toLowerCase()
            ? existing.image_url
            : d.image_url,
          d.base_price ?? existing.base_price,
          nextToppingsPrice,
          nextPlainEnabled,
          nextToppingsEnabled,
          d.stock_units ?? existing.stock_units,
          d.low_stock_threshold ?? existing.low_stock_threshold,
          d.purchase_unit ?? existing.purchase_unit,
          d.consumption_unit ?? existing.consumption_unit,
          d.scoops_per_packet ?? existing.scoops_per_packet,
          d.is_active ?? existing.is_active,
          req.params.id,
        ]
      );

      const row = updatedRes.rows[0];
      if (d.stock_units !== undefined && Number(d.stock_units) !== Number(existing.stock_units)) {
        const delta = Number(d.stock_units) - Number(existing.stock_units);
        await tx.query(
          `INSERT INTO product_stock_movements (
            product_id, flavour_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, actor_id
          ) VALUES ($1, $2, 'MANUAL_ADJUSTMENT', $3, $4, 'product', $1, 'Manual stock adjustment via Catalog', $5)`,
          [row.id, row.flavour_id ?? null, delta, Number(row.stock_units), req.user!.id]
        );
        if (row.flavour_id) {
          await tx.query(
            `UPDATE flavours
             SET stock_units = GREATEST(0, stock_units + $1), updated_at = NOW()
             WHERE id = $2`,
            [delta, row.flavour_id]
          );
        }
        if (isHybridLocalEnabled()) {
          const clientAdjustmentId = crypto.randomUUID();
          await enqueueSyncOutbox(tx, 'STOCK_ADJUSTMENT', clientAdjustmentId, {
            clientAdjustmentId,
            productId: row.id,
            stockUnitsDelta: delta,
            reason: 'Manual stock adjustment via Catalog',
            adjustedAt: new Date().toISOString(),
            actorId: req.user!.id,
          });
        }
      }
      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'PRODUCT_UPDATED',
          entityType: 'product',
          entityId: row.id,
          details: d,
          terminalId: req.terminalId,
        },
        tx
      );
      return row;
    });

    if (!updated) {
      res.status(404).json({ error: 'Product not found' });
      return;
    }
    if ('errorStatus' in updated && updated.errorStatus) {
      res.status(updated.errorStatus).json({ error: updated.errorMessage });
      return;
    }

    res.json({
      product: {
        ...updated,
        image_url: toVersionedProductImageUrl(updated.id, updated.image_url, updated.is_active !== false),
        base_price: Number(updated.base_price),
        toppings_price: updated.toppings_price !== null ? Number(updated.toppings_price) : null,
        plain_enabled: Boolean(updated.plain_enabled ?? true),
        toppings_enabled: Boolean(updated.toppings_enabled ?? false),
      },
    });
  } catch (err) {
    next(err);
  }
});

const deleteProductSchema = z.object({
  reason: z.string().trim().min(3, 'Deletion reason (at least 3 characters) is required').max(300),
});

catalogRouter.delete('/products/:id', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid product ID' });
      return;
    }
    const parsed = deleteProductSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'A deletion reason (at least 3 characters) is required' });
      return;
    }

    const productId = idCheck.data;
    const reason = parsed.data.reason;
    const outcome = await getDb().transaction(async (tx) => {
      const prodRes = await tx.query<{ id: string; name: string; is_active: boolean }>(
        'SELECT id, name, is_active FROM products WHERE id = $1 FOR UPDATE',
        [productId]
      );
      const prod = prodRes.rows[0];
      if (!prod) {
        return { status: 404 as const, error: 'Product not found' };
      }

      const [salesRef, purRef, recRef, snapRef, movRef, orderRef] = await Promise.all([
        tx.query<{ c: number }>('SELECT COUNT(*)::int AS c FROM sale_items WHERE product_id = $1', [productId]),
        tx.query<{ c: number }>('SELECT COUNT(*)::int AS c FROM product_purchases WHERE product_id = $1', [productId]),
        tx.query<{ c: number }>('SELECT COUNT(*)::int AS c FROM recipes WHERE product_id = $1', [productId]),
        tx.query<{ c: number }>(
          'SELECT COUNT(*)::int AS c FROM opening_stock_snapshots WHERE product_id = $1',
          [productId]
        ),
        tx.query<{ c: number }>(
          'SELECT COUNT(*)::int AS c FROM product_stock_movements WHERE product_id = $1',
          [productId]
        ),
        tx.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM open_orders WHERE items::text LIKE '%' || $1 || '%'`,
          [productId]
        ),
      ]);
      const totalRefs =
        (salesRef.rows[0]?.c ?? 0) +
        (purRef.rows[0]?.c ?? 0) +
        (recRef.rows[0]?.c ?? 0) +
        (snapRef.rows[0]?.c ?? 0) +
        (movRef.rows[0]?.c ?? 0) +
        (orderRef.rows[0]?.c ?? 0);

      if (totalRefs === 0) {
        await tx.query('DELETE FROM products WHERE id = $1', [productId]);
        await recordAudit(
          {
            actorId: req.user!.id,
            action: 'PRODUCT_DELETED',
            entityType: 'product',
            entityId: productId,
            details: { name: prod.name, reason, mode: 'PERMANENT' },
            terminalId: req.terminalId,
          },
          tx
        );
        return { status: 200 as const, action: 'DELETED', message: `${prod.name} permanently deleted.` };
      }

      if (!prod.is_active) {
        return { status: 409 as const, error: `${prod.name} is already archived.` };
      }

      await tx.query(
        `UPDATE products
         SET is_active = FALSE, archived_at = NOW(), archived_by = $1, archive_reason = $2, updated_at = NOW()
         WHERE id = $3`,
        [req.user!.id, reason, productId]
      );
      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'PRODUCT_ARCHIVED',
          entityType: 'product',
          entityId: productId,
          details: { name: prod.name, reason, mode: 'ARCHIVED', totalRefs },
          terminalId: req.terminalId,
        },
        tx
      );
      return {
        status: 200 as const,
        action: 'ARCHIVED',
        message: `${prod.name} has historical records and has been archived from active Menu & POS.`,
      };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }
    res.json({ action: outcome.action, message: outcome.message });
  } catch (err) {
    next(err);
  }
});

const createFlavourSchema = z.object({
  name: z.string().trim().min(1).max(80),
  stock_units: z.number().int().min(0).optional(),
  low_stock_threshold: z.number().int().min(0).optional(),
});

catalogRouter.post('/flavours', requirePermission('can_manage_products'), async (req, res, next) => {
  try {
    const parsed = createFlavourSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid flavour payload' });
      return;
    }

    const resInsert = await getDb().query(
      `INSERT INTO flavours (name, stock_units, low_stock_threshold)
       VALUES ($1, $2, $3) RETURNING *`,
      [parsed.data.name, parsed.data.stock_units ?? 100, parsed.data.low_stock_threshold ?? 15]
    );

    await recordAudit({
      actorId: req.user!.id,
      action: 'FLAVOUR_CREATED',
      entityType: 'flavour',
      entityId: resInsert.rows[0].id,
      details: { name: parsed.data.name },
      terminalId: req.terminalId,
    });

    res.status(201).json({ flavour: resInsert.rows[0] });
  } catch (err: any) {
    if (err?.code === '23505') {
      res.status(409).json({ error: 'Flavour already exists' });
      return;
    }
    next(err);
  }
});

const updateFlavourSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  stock_units: z.number().int().min(0).optional(),
  low_stock_threshold: z.number().int().min(0).optional(),
  is_active: z.boolean().optional(),
});

catalogRouter.patch('/flavours/:id', async (req, res, next) => {
  try {
    const parsed = updateFlavourSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid flavour update' });
      return;
    }

    if (
      req.user!.role !== 'ADMIN' &&
      !req.user!.can_manage_inventory &&
      !req.user!.can_manage_products
    ) {
      res.status(403).json({ error: 'Not authorized to update flavours' });
      return;
    }

    const flavourId = parseUuid(req.params.id);
    if (!flavourId) {
      res.status(400).json({ error: 'Invalid flavour ID' });
      return;
    }

    const updated = await getDb().transaction(async (tx) => {
      const existingRes = await tx.query('SELECT * FROM flavours WHERE id = $1 FOR UPDATE', [flavourId]);
      const existing = existingRes.rows[0];
      if (!existing) {
        return null;
      }

      const d = parsed.data;
      const updatedRes = await tx.query(
        `UPDATE flavours SET
          name = $1,
          stock_units = $2,
          low_stock_threshold = $3,
          is_active = $4,
          updated_at = NOW()
         WHERE id = $5 RETURNING *`,
        [
          d.name ?? existing.name,
          d.stock_units ?? existing.stock_units,
          d.low_stock_threshold ?? existing.low_stock_threshold,
          d.is_active ?? existing.is_active,
          req.params.id,
        ]
      );

      const row = updatedRes.rows[0];
      if (d.stock_units !== undefined && Number(d.stock_units) !== Number(existing.stock_units)) {
        const delta = Number(d.stock_units) - Number(existing.stock_units);
        const linkedProducts = await tx.query<{ id: string; stock_units: number }>(
          'SELECT id, stock_units FROM products WHERE flavour_id = $1 FOR UPDATE',
          [row.id]
        );
        for (const prod of linkedProducts.rows) {
          const nextProductStock = Math.max(0, Number(prod.stock_units) + delta);
          const appliedDelta = nextProductStock - Number(prod.stock_units);
          await tx.query(
            'UPDATE products SET stock_units = $1, updated_at = NOW() WHERE id = $2',
            [nextProductStock, prod.id]
          );
          await tx.query(
            `INSERT INTO product_stock_movements (
              product_id, flavour_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, actor_id
            ) VALUES ($1, $2, 'MANUAL_ADJUSTMENT', $3, $4, 'flavour', $2, 'Manual flavour stock adjustment via Catalog', $5)`,
            [prod.id, row.id, appliedDelta, nextProductStock, req.user!.id]
          );
        }
      }

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'FLAVOUR_UPDATED',
          entityType: 'flavour',
          entityId: row.id,
          details: d,
          terminalId: req.terminalId,
        },
        tx
      );
      return row;
    });

    if (!updated) {
      res.status(404).json({ error: 'Flavour not found' });
      return;
    }

    res.json({ flavour: updated });
  } catch (err) {
    next(err);
  }
});

// Read-only diagnostic identifying any products whose stock_units differ from linked flavour stock_units
catalogRouter.get('/stock-discrepancies', async (req, res, next) => {
  try {
    if (
      req.user!.role !== 'ADMIN' &&
      req.user!.role !== 'MANAGER' &&
      !req.user!.can_manage_inventory
    ) {
      res.status(403).json({ error: 'Not authorized to inspect stock discrepancies' });
      return;
    }

    const result = await getDb().query<{
      product_id: string;
      product_name: string;
      category_name: string;
      product_stock_units: number;
      flavour_id: string;
      flavour_name: string;
      flavour_stock_units: number;
      difference: number;
    }>(
      `SELECT p.id AS product_id, p.name AS product_name, c.name AS category_name,
              p.stock_units::int AS product_stock_units,
              f.id AS flavour_id, f.name AS flavour_name,
              f.stock_units::int AS flavour_stock_units,
              (p.stock_units - f.stock_units)::int AS difference
       FROM products p
       JOIN categories c ON c.id = p.category_id
       JOIN flavours f ON f.id = p.flavour_id
       WHERE p.stock_units <> f.stock_units
       ORDER BY c.sort_order ASC, p.name ASC`
    );

    res.json({
      discrepancies: result.rows,
      count: result.rows.length,
    });
  } catch (err) {
    next(err);
  }
});
