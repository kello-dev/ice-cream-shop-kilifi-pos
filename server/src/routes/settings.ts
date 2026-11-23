import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../utils/audit.js';

export const settingsRouter = Router();

settingsRouter.use(requireAuth);

settingsRouter.get('/', async (_req, res, next) => {
  try {
    const result = await getDb().query('SELECT key, value, updated_at FROM settings');
    const settings: Record<string, unknown> = {};
    for (const row of result.rows) {
      settings[row.key] = row.value;
    }
    res.json({ settings });
  } catch (err) {
    next(err);
  }
});

const updateSettingsSchema = z.object({
  tax_config: z
    .object({
      rate: z.number().min(0).max(100),
      inclusive: z.boolean(),
      label: z.string().trim().min(1).max(32),
    })
    .optional(),
  shop_info: z
    .object({
      name: z.string().trim().min(1).max(120),
      tagline: z.string().trim().max(200),
      currency: z.string().trim().min(1).max(12),
      address: z.string().trim().max(200).optional(),
      phone: z.string().trim().max(40).optional(),
    })
    .optional(),
});

settingsRouter.put('/', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const parsed = updateSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid settings payload', details: parsed.error.flatten() });
      return;
    }

    const entries = Object.entries(parsed.data).filter(([, v]) => v !== undefined);
    for (const [key, value] of entries) {
      await getDb().query(
        `INSERT INTO settings (key, value, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3, NOW())
         ON CONFLICT (key) DO UPDATE SET
           value = EXCLUDED.value,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()`,
        [key, JSON.stringify(value), req.user!.id]
      );
    }

    await recordAudit({
      actorId: req.user!.id,
      action: 'SETTINGS_UPDATED',
      entityType: 'settings',
      details: parsed.data,
      terminalId: req.terminalId,
    });

    const result = await getDb().query('SELECT key, value FROM settings');
    const settings: Record<string, unknown> = {};
    for (const row of result.rows) {
      settings[row.key] = row.value;
    }
    res.json({ settings });
  } catch (err) {
    next(err);
  }
});
