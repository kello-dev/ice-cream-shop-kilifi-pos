import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { recordIngredientMovement } from '../services/inventoryService.js';
import { round4, round6 } from '../utils/units.js';
import { recordAudit } from '../utils/audit.js';

export const purchasesRouter = Router();

purchasesRouter.use(requireAuth);
purchasesRouter.use(requireRole('ADMIN', 'MANAGER'));

function canManagePurchasing(user: Express.Request['user']) {
  return Boolean(user && (user.role === 'ADMIN' || user.can_manage_suppliers_purchases));
}

// Suppliers
purchasesRouter.get('/suppliers', async (_req, res, next) => {
  try {
    const result = await getDb().query('SELECT * FROM suppliers ORDER BY name ASC');
    res.json({ suppliers: result.rows });
  } catch (err) {
    next(err);
  }
});

const supplierSchema = z.object({
  name: z.string().trim().min(2).max(140),
  contact_person: z.string().trim().max(120).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  email: z.string().trim().email().optional().or(z.literal('')).nullable(),
  address: z.string().trim().max(300).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});

purchasesRouter.post('/suppliers', async (req, res, next) => {
  try {
    if (!canManagePurchasing(req.user)) {
      res.status(403).json({ error: 'Not authorized to manage suppliers' });
      return;
    }
    const parsed = supplierSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid supplier payload' });
      return;
    }
    const d = parsed.data;
    const result = await getDb().query(
      `INSERT INTO suppliers (name, contact_person, phone, email, address, notes)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [d.name, d.contact_person ?? null, d.phone ?? null, d.email || null, d.address ?? null, d.notes ?? null]
    );
    res.status(201).json({ supplier: result.rows[0] });
  } catch (err: any) {
    if (err?.code === '23505') {
      res.status(409).json({ error: 'Supplier already exists' });
      return;
    }
    next(err);
  }
});

// Purchase Orders (creating a PO does NOT increase stock)
purchasesRouter.get('/orders', async (_req, res, next) => {
  try {
    const ordersRes = await getDb().query(
      `SELECT po.*, s.name AS supplier_name, u.full_name AS created_by_name
       FROM purchase_orders po
       JOIN suppliers s ON s.id = po.supplier_id
       LEFT JOIN users u ON u.id = po.created_by
       ORDER BY po.created_at DESC
       LIMIT 100`
    );

    const poIds = ordersRes.rows.map((o) => o.id);
    const itemsMap: Record<string, any[]> = {};
    if (poIds.length > 0) {
      const itemsRes = await getDb().query(
        `SELECT poi.*, i.name AS ingredient_name, i.sku, i.purchase_unit, i.consumption_unit, i.conversion_factor
         FROM purchase_order_items poi
         JOIN ingredients i ON i.id = poi.ingredient_id
         WHERE poi.purchase_order_id = ANY($1::uuid[])`,
        [poIds]
      );
      for (const row of itemsRes.rows) {
        if (!itemsMap[row.purchase_order_id]) itemsMap[row.purchase_order_id] = [];
        itemsMap[row.purchase_order_id].push({
          ...row,
          ordered_qty: Number(row.ordered_qty),
          received_qty: Number(row.received_qty),
          unit_cost: Number(row.unit_cost),
          conversion_factor: Number(row.conversion_factor),
        });
      }
    }

    res.json({
      orders: ordersRes.rows.map((o) => ({
        ...o,
        total_estimated_cost: Number(o.total_estimated_cost),
        items: itemsMap[o.id] || [],
      })),
    });
  } catch (err) {
    next(err);
  }
});

const createPoSchema = z.object({
  supplierId: z.string().uuid(),
  notes: z.string().trim().max(500).nullable().optional(),
  items: z
    .array(
      z.object({
        ingredientId: z.string().uuid(),
        orderedQty: z.number().positive(),
        unitCost: z.number().min(0),
      })
    )
    .min(1),
});

purchasesRouter.post('/orders', async (req, res, next) => {
  try {
    if (!canManagePurchasing(req.user)) {
      res.status(403).json({ error: 'Not authorized to create purchase orders' });
      return;
    }

    const parsed = createPoSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid purchase order payload', details: parsed.error.flatten() });
      return;
    }

    const d = parsed.data;
    const totalCost = Number(
      d.items.reduce((sum, i) => sum + i.orderedQty * i.unitCost, 0).toFixed(2)
    );
    const poNumber = `PO-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

    const created = await getDb().transaction(async (tx) => {
      const poRes = await tx.query(
        `INSERT INTO purchase_orders (po_number, supplier_id, status, notes, total_estimated_cost, created_by)
         VALUES ($1, $2, 'ORDERED', $3, $4, $5) RETURNING *`,
        [poNumber, d.supplierId, d.notes ?? null, totalCost, req.user!.id]
      );
      const po = poRes.rows[0];

      for (const item of d.items) {
        await tx.query(
          `INSERT INTO purchase_order_items (purchase_order_id, ingredient_id, ordered_qty, received_qty, unit_cost)
           VALUES ($1, $2, $3, 0, $4)`,
          [po.id, item.ingredientId, item.orderedQty, item.unitCost]
        );
      }

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'PURCHASE_ORDER_CREATED',
          entityType: 'purchase_order',
          entityId: po.id,
          details: { po_number: poNumber, total_estimated_cost: totalCost },
          terminalId: req.terminalId,
        },
        tx
      );

      return po;
    });

    res.status(201).json({ order: created });
  } catch (err) {
    next(err);
  }
});

const receiveGoodsSchema = z.object({
  receiptReference: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(500).optional(),
  items: z
    .array(
      z.object({
        purchaseOrderItemId: z.string().uuid(),
        receivedQty: z.number().positive(), // in purchase_unit
        unitCost: z.number().min(0).optional(),
      })
    )
    .min(1),
});

purchasesRouter.post('/orders/:id/receive', async (req, res, next) => {
  try {
    if (!canManagePurchasing(req.user)) {
      res.status(403).json({ error: 'Not authorized to receive goods' });
      return;
    }

    const parsed = receiveGoodsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid goods receiving payload', details: parsed.error.flatten() });
      return;
    }

    const poId = String(req.params.id);
    const result = await getDb().transaction(async (tx) => {
      const poRes = await tx.query('SELECT * FROM purchase_orders WHERE id = $1', [poId]);
      const po = poRes.rows[0];
      if (!po) return null;
      if (po.status === 'CANCELLED' || po.status === 'RECEIVED') {
        throw new Error(`Cannot receive goods for PO in status ${po.status}`);
      }

      const grRes = await tx.query<{ id: string }>(
        `INSERT INTO goods_receipts (purchase_order_id, receipt_reference, notes, received_by)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [poId, parsed.data.receiptReference ?? null, parsed.data.notes ?? null, req.user!.id]
      );
      const goodsReceiptId = grRes.rows[0].id;

      for (const rec of parsed.data.items) {
        const poiRes = await tx.query<any>(
          `SELECT poi.*, i.conversion_factor, i.purchase_cost
           FROM purchase_order_items poi
           JOIN ingredients i ON i.id = poi.ingredient_id
           WHERE poi.id = $1 AND poi.purchase_order_id = $2`,
          [rec.purchaseOrderItemId, poId]
        );
        const poi = poiRes.rows[0];
        if (!poi) {
          throw new Error(`PO item not found: ${rec.purchaseOrderItemId}`);
        }

        const nextReceived = round4(Number(poi.received_qty) + rec.receivedQty);
        const effectivePurchaseCost = rec.unitCost ?? Number(poi.unit_cost);
        const conversionFactor = Number(poi.conversion_factor || 1);

        await tx.query(
          'UPDATE purchase_order_items SET received_qty = $1, unit_cost = $2 WHERE id = $3',
          [nextReceived, effectivePurchaseCost, poi.id]
        );

        // Update ingredient purchase cost when goods are received
        await tx.query(
          'UPDATE ingredients SET purchase_cost = $1, updated_at = NOW() WHERE id = $2',
          [effectivePurchaseCost, poi.ingredient_id]
        );

        // Convert received purchase units -> consumption units for inventory stock
        const addedConsumptionUnits = round4(rec.receivedQty * conversionFactor);
        const unitCostPerConsumption = round6(effectivePurchaseCost / conversionFactor);

        await recordIngredientMovement(
          {
            ingredientId: poi.ingredient_id,
            movementType: 'PURCHASE_RECEIPT',
            quantityDelta: addedConsumptionUnits,
            unitCostSnapshot: unitCostPerConsumption,
            reason: `Goods received for ${po.po_number}${parsed.data.receiptReference ? ` (Ref: ${parsed.data.receiptReference})` : ''}`,
            goodsReceiptId,
            actorId: req.user!.id,
            terminalId: req.terminalId ?? null,
          },
          tx
        );
      }

      const allItemsRes = await tx.query<{ ordered_qty: string; received_qty: string }>(
        'SELECT ordered_qty, received_qty FROM purchase_order_items WHERE purchase_order_id = $1',
        [poId]
      );
      const fullyReceived = allItemsRes.rows.every(
        (r) => Number(r.received_qty) >= Number(r.ordered_qty)
      );
      const nextStatus = fullyReceived ? 'RECEIVED' : 'PARTIALLY_RECEIVED';

      await tx.query('UPDATE purchase_orders SET status = $1, updated_at = NOW() WHERE id = $2', [
        nextStatus,
        poId,
      ]);

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'GOODS_RECEIVED',
          entityType: 'purchase_order',
          entityId: poId,
          details: { status: nextStatus, goodsReceiptId },
          terminalId: req.terminalId,
        },
        tx
      );

      return { status: nextStatus, goodsReceiptId };
    });

    if (!result) {
      res.status(404).json({ error: 'Purchase order not found' });
      return;
    }

    res.json(result);
  } catch (err: any) {
    if (err?.message?.startsWith('Cannot receive') || err?.message?.startsWith('PO item')) {
      res.status(400).json({ error: err.message });
      return;
    }
    next(err);
  }
});

// Product Stock Purchases (Packet-to-Scoop Conversion)
purchasesRouter.get('/product-stock', async (_req, res, next) => {
  try {
    const result = await getDb().query(
      `SELECT pp.*, p.name AS product_name, c.name AS category_name,
              p.purchase_unit, p.consumption_unit,
              s.name AS supplier_name, u.full_name AS actor_name
       FROM product_purchases pp
       JOIN products p ON p.id = pp.product_id
       JOIN categories c ON c.id = p.category_id
       LEFT JOIN suppliers s ON s.id = pp.supplier_id
       LEFT JOIN users u ON u.id = pp.actor_id
       ORDER BY pp.purchase_date DESC, pp.created_at DESC
       LIMIT 200`
    );

    res.json({
      purchases: result.rows.map((r) => ({
        ...r,
        packets_purchased: Number(r.packets_purchased),
        scoops_per_packet_snapshot: Number(r.scoops_per_packet_snapshot),
        total_scoops_received: Number(r.total_scoops_received),
        total_cost: Number(r.total_cost),
        cost_per_scoop: Number(r.cost_per_scoop),
      })),
    });
  } catch (err) {
    next(err);
  }
});

const productStockPurchaseSchema = z.object({
  productId: z.string().uuid(),
  supplierId: z.string().uuid().nullable().optional(),
  packetsPurchased: z.number().finite().positive(),
  scoopsPerPacket: z.number().finite().positive().optional(),
  totalCost: z.number().finite().min(0),
  purchaseDate: z.string().optional(),
  notes: z.string().trim().max(400).optional(),
  clientPurchaseId: z.string().uuid().optional(),
});

purchasesRouter.post('/product-stock', async (req, res, next) => {
  try {
    if (!canManagePurchasing(req.user)) {
      res.status(403).json({ error: 'Not authorized to record product purchases' });
      return;
    }

    const parsed = productStockPurchaseSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid product purchase payload', details: parsed.error.flatten() });
      return;
    }

    const d = parsed.data;
    const outcome = await getDb().transaction(async (tx) => {
      if (d.clientPurchaseId) {
        const dupRes = await tx.query<{ id: string }>(
          'SELECT id FROM product_purchases WHERE client_purchase_id = $1',
          [d.clientPurchaseId]
        );
        if (dupRes.rows.length > 0) {
          return {
            status: 409,
            error: 'Duplicate stock purchase submission ignored. This purchase was already recorded.',
          };
        }
      }

      const prodRes = await tx.query<{
        id: string;
        name: string;
        flavour_id: string | null;
        scoops_per_packet: string;
      }>('SELECT id, name, flavour_id, scoops_per_packet FROM products WHERE id = $1 FOR UPDATE', [
        d.productId,
      ]);
      const prod = prodRes.rows[0];
      if (!prod) return { status: 404, error: 'Product not found' };

      const conversionRate = d.scoopsPerPacket ?? Number(prod.scoops_per_packet || 1);
      const totalScoopsReceived = Math.round(d.packetsPurchased * conversionRate);
      if (totalScoopsReceived <= 0) {
        return { status: 400, error: 'Total equivalent scoops must be at least 1' };
      }

      const costPerScoop = Number((d.totalCost / totalScoopsReceived).toFixed(4));

      const insRes = await tx.query(
        `INSERT INTO product_purchases (
          product_id, supplier_id, packets_purchased, scoops_per_packet_snapshot,
          total_scoops_received, total_cost, cost_per_scoop, purchase_date, notes, actor_id,
          client_purchase_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        RETURNING *`,
        [
          prod.id,
          d.supplierId ?? null,
          d.packetsPurchased,
          conversionRate,
          totalScoopsReceived,
          d.totalCost,
          costPerScoop,
          d.purchaseDate ? new Date(d.purchaseDate) : new Date(),
          d.notes ?? null,
          req.user!.id,
          d.clientPurchaseId ?? null,
        ]
      );

      await tx.query(
        `UPDATE products SET
          stock_units = stock_units + $1,
          scoops_per_packet = $2,
          last_purchase_cost = $3,
          updated_at = NOW()
         WHERE id = $4`,
        [totalScoopsReceived, conversionRate, d.totalCost, prod.id]
      );

      if (prod.flavour_id) {
        await tx.query(
          'UPDATE flavours SET stock_units = stock_units + $1, updated_at = NOW() WHERE id = $2',
          [totalScoopsReceived, prod.flavour_id]
        );
      }

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'PRODUCT_PURCHASE_RECORDED',
          entityType: 'product_purchase',
          entityId: insRes.rows[0].id,
          details: {
            product: prod.name,
            packets_purchased: d.packetsPurchased,
            scoops_per_packet: conversionRate,
            total_scoops_received: totalScoopsReceived,
            total_cost: d.totalCost,
            cost_per_scoop: costPerScoop,
          },
          terminalId: req.terminalId,
        },
        tx
      );

      return { status: 201, purchase: insRes.rows[0] };
    });

    if (outcome.status !== 201) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    const p = outcome.purchase;
    res.status(201).json({
      purchase: {
        ...p,
        packets_purchased: Number(p.packets_purchased),
        scoops_per_packet_snapshot: Number(p.scoops_per_packet_snapshot),
        total_scoops_received: Number(p.total_scoops_received),
        total_cost: Number(p.total_cost),
        cost_per_scoop: Number(p.cost_per_scoop),
      },
    });
  } catch (err: any) {
    if (err?.code === '23505') {
      res.status(409).json({ error: 'Duplicate stock purchase submission ignored. This purchase was already recorded.' });
      return;
    }
    console.error('Stock purchase recording failed:', err);
    res.status(500).json({ error: 'Database error while recording stock purchase. No stock was updated.' });
  }
});
