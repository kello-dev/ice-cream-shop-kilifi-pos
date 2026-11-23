import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { processSale, ServiceError } from '../services/salesService.js';

export const syncRouter = Router();

syncRouter.use(requireAuth);

const syncItemSchema = z.object({
  productId: z.string().uuid(),
  flavourId: z.string().uuid().nullable().optional(),
  hasToppings: z.boolean().optional(),
  quantity: z.number().int().min(1).max(500),
  unitPrice: z.number().min(0).optional(),
});

const syncTxSchema = z.object({
  clientTxId: z.string().uuid(),
  receiptNumber: z.string().trim().min(3).max(64),
  terminalId: z.string().trim().min(1).max(64),
  items: z.array(syncItemSchema).min(1),
  discountAmount: z.number().min(0).optional(),
  discountReason: z.string().trim().max(240).optional(),
  discountAuthorizedBy: z.string().uuid().nullable().optional(),
  paymentMethod: z.literal('CASH'),
  amountTendered: z.number().min(0).optional(),
  soldAt: z.string().datetime(),
});

const batchSyncSchema = z.object({
  transactions: z.array(syncTxSchema).max(200),
});

syncRouter.post('/transactions', async (req, res, next) => {
  try {
    const parsed = batchSyncSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid sync batch payload', details: parsed.error.flatten() });
      return;
    }

    const results: Array<{
      clientTxId: string;
      status: 'SYNCED' | 'DEDUPLICATED' | 'CONFLICT' | 'ERROR';
      saleId?: string;
      receiptNumber?: string;
      syncNotes?: string | null;
      error?: string;
    }> = [];

    for (const tx of parsed.data.transactions) {
      try {
        const resSale = await processSale(
          {
            ...tx,
            createdOffline: true,
          },
          req.user!
        );

        results.push({
          clientTxId: tx.clientTxId,
          status: resSale.deduplicated
            ? 'DEDUPLICATED'
            : resSale.sale.sync_status === 'CONFLICT'
            ? 'CONFLICT'
            : 'SYNCED',
          saleId: resSale.sale.id,
          receiptNumber: resSale.sale.receipt_number,
          syncNotes: resSale.sale.sync_notes,
        });
      } catch (err) {
        results.push({
          clientTxId: tx.clientTxId,
          status: 'ERROR',
          error: err instanceof ServiceError ? err.message : 'Failed to synchronize transaction',
        });
      }
    }

    res.json({ results });
  } catch (err) {
    next(err);
  }
});
