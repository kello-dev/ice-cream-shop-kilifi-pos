import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { recordIngredientMovement } from '../services/inventoryService.js';
import { round4, round6 } from '../utils/units.js';
import { recordAudit } from '../utils/audit.js';
import { enqueueSyncOutbox, isHybridLocalEnabled } from '../services/hybridSyncService.js';
import crypto from 'node:crypto';
import { parseDateQueryParam, parseUuid } from '../utils/validation.js';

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
    await recordAudit({
      actorId: req.user!.id,
      action: 'SUPPLIER_CREATED',
      entityType: 'supplier',
      entityId: result.rows[0].id,
      details: { name: result.rows[0].name },
      terminalId: req.terminalId,
    });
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

    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid purchase order ID' });
      return;
    }
    const poId = idCheck.data;

    // Aggregate duplicate item IDs in the same request and sort by ID for consistent lock ordering
    const aggregatedItems = new Map<string, { purchaseOrderItemId: string; receivedQty: number; unitCost?: number }>();
    for (const item of parsed.data.items) {
      const existing = aggregatedItems.get(item.purchaseOrderItemId);
      if (existing) {
        existing.receivedQty = round4(existing.receivedQty + item.receivedQty);
        if (item.unitCost !== undefined) existing.unitCost = item.unitCost;
      } else {
        aggregatedItems.set(item.purchaseOrderItemId, { ...item });
      }
    }
    const sortedItems = Array.from(aggregatedItems.values()).sort((a, b) =>
      a.purchaseOrderItemId.localeCompare(b.purchaseOrderItemId)
    );

    const outcome = await getDb().transaction(async (tx) => {
      const poRes = await tx.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [poId]);
      const po = poRes.rows[0];
      if (!po) return { httpStatus: 404 as const, error: 'Purchase order not found' };
      if (po.status === 'CANCELLED') {
        return { httpStatus: 400 as const, error: `Cannot receive goods for PO in status ${po.status}` };
      }
      if (po.status === 'RECEIVED') {
        return { httpStatus: 409 as const, error: 'Purchase order has already been fully received' };
      }

      const grRes = await tx.query<{ id: string }>(
        `INSERT INTO goods_receipts (purchase_order_id, receipt_reference, notes, received_by)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [poId, parsed.data.receiptReference ?? null, parsed.data.notes ?? null, req.user!.id]
      );
      const goodsReceiptId = grRes.rows[0].id;

      for (const rec of sortedItems) {
        const poiRes = await tx.query<any>(
          `SELECT poi.*, i.conversion_factor, i.purchase_cost
           FROM purchase_order_items poi
           JOIN ingredients i ON i.id = poi.ingredient_id
           WHERE poi.id = $1 AND poi.purchase_order_id = $2
           FOR UPDATE OF poi`,
          [rec.purchaseOrderItemId, poId]
        );
        const poi = poiRes.rows[0];
        if (!poi) {
          throw new Error(`PO item not found: ${rec.purchaseOrderItemId}`);
        }

        const remainingQty = round4(Number(poi.ordered_qty) - Number(poi.received_qty));
        if (remainingQty <= 0) {
          throw new Error(`PO item already fully received: ${rec.purchaseOrderItemId}`);
        }
        if (rec.receivedQty > remainingQty + 0.0001) {
          throw new Error(
            `Cannot receive ${rec.receivedQty} for PO item ${rec.purchaseOrderItemId}; only ${remainingQty} remaining`
          );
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

      return { httpStatus: 200 as const, status: nextStatus, goodsReceiptId };
    });

    if (outcome.httpStatus !== 200) {
      res.status(outcome.httpStatus).json({ error: outcome.error });
      return;
    }

    res.json({ status: outcome.status, goodsReceiptId: outcome.goodsReceiptId });
  } catch (err: any) {
    if (
      err?.message?.startsWith('Cannot receive') ||
      err?.message?.startsWith('PO item')
    ) {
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
              COALESCE(pp.purchase_unit, p.purchase_unit) AS purchase_unit, p.consumption_unit,
              s.name AS supplier_name, u.full_name AS actor_name,
              eu.full_name AS edited_by_name
       FROM product_purchases pp
       JOIN products p ON p.id = pp.product_id
       JOIN categories c ON c.id = p.category_id
       LEFT JOIN suppliers s ON s.id = pp.supplier_id
       LEFT JOIN users u ON u.id = pp.actor_id
       LEFT JOIN users eu ON eu.id = pp.edited_by
       WHERE COALESCE(pp.status, 'ACTIVE') = 'ACTIVE'
       ORDER BY pp.purchase_date DESC, pp.created_at DESC
       LIMIT 200`
    );

    res.json({
      purchases: result.rows.map((r) => ({
        ...r,
        packets_purchased: Number(r.packets_purchased),
        scoops_per_packet_snapshot: Number(r.scoops_per_packet_snapshot),
        total_scoops_received: Number(r.total_scoops_received),
        subtotal: Number(r.subtotal ?? r.total_cost),
        vat_rate: Number(r.vat_rate ?? 0),
        vat_amount: Number(r.vat_amount ?? 0),
        vat_treatment: r.vat_treatment || 'EXEMPT',
        total_cost: Number(r.total_cost),
        cost_per_scoop: Number(r.cost_per_scoop),
      })),
    });
  } catch (err) {
    next(err);
  }
});

// Full filtered export dataset + audit/edit history for genuine XLSX generation
purchasesRouter.get('/product-stock/export', async (req, res, next) => {
  try {
    const fromCheck = parseDateQueryParam(req.query.from, 'from');
    const toCheck = parseDateQueryParam(req.query.to, 'to');
    if (!fromCheck.ok || !toCheck.ok) {
      res.status(400).json({ error: !fromCheck.ok ? fromCheck.error : (!toCheck.ok ? toCheck.error : 'Invalid date') });
      return;
    }
    const fromParam = fromCheck.value;
    const toParam = toCheck.value;
    const rawSupplierId = typeof req.query.supplierId === 'string' && req.query.supplierId ? req.query.supplierId : null;
    const supplierId = rawSupplierId ? parseUuid(rawSupplierId) : null;
    if (rawSupplierId && !supplierId) {
      res.status(400).json({ error: 'Invalid supplierId' });
      return;
    }
    const rawProductId = typeof req.query.productId === 'string' && req.query.productId ? req.query.productId : null;
    const productId = rawProductId ? parseUuid(rawProductId) : null;
    if (rawProductId && !productId) {
      res.status(400).json({ error: 'Invalid productId' });
      return;
    }

    const conditions: string[] = [`COALESCE(pp.status, 'ACTIVE') = 'ACTIVE'`];
    const params: any[] = [];
    if (fromParam) {
      params.push(fromParam);
      conditions.push(`pp.purchase_date >= $${params.length}::timestamptz`);
    }
    if (toParam) {
      params.push(toParam);
      conditions.push(`pp.purchase_date <= $${params.length}::timestamptz`);
    }
    if (supplierId) {
      params.push(supplierId);
      conditions.push(`pp.supplier_id = $${params.length}`);
    }
    if (productId) {
      params.push(productId);
      conditions.push(`pp.product_id = $${params.length}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await getDb().query(
      `SELECT pp.*, p.name AS product_name, c.name AS category_name,
              COALESCE(pp.purchase_unit, p.purchase_unit) AS purchase_unit, p.consumption_unit,
              s.name AS supplier_name, u.full_name AS actor_name,
              eu.full_name AS edited_by_name
       FROM product_purchases pp
       JOIN products p ON p.id = pp.product_id
       JOIN categories c ON c.id = p.category_id
       LEFT JOIN suppliers s ON s.id = pp.supplier_id
       LEFT JOIN users u ON u.id = pp.actor_id
       LEFT JOIN users eu ON eu.id = pp.edited_by
       ${where}
       ORDER BY pp.purchase_date DESC, pp.created_at DESC`,
      params
    );

    const purchaseIds = result.rows.map((r) => r.id);
    let auditHistory: any[] = [];
    if (purchaseIds.length > 0) {
      const auditRes = await getDb().query(
        `SELECT al.id, al.entity_id, al.action, al.details, al.created_at, u.full_name AS actor_name
         FROM audit_logs al
         LEFT JOIN users u ON u.id = al.actor_id
         WHERE al.entity_type = 'product_purchase' AND al.entity_id = ANY($1::text[])
         ORDER BY al.created_at DESC`,
        [purchaseIds]
      );
      auditHistory = auditRes.rows;
    }

    res.json({
      purchases: result.rows.map((r) => ({
        ...r,
        packets_purchased: Number(r.packets_purchased),
        scoops_per_packet_snapshot: Number(r.scoops_per_packet_snapshot),
        total_scoops_received: Number(r.total_scoops_received),
        subtotal: Number(r.subtotal ?? r.total_cost),
        vat_rate: Number(r.vat_rate ?? 0),
        vat_amount: Number(r.vat_amount ?? 0),
        vat_treatment: r.vat_treatment || 'EXEMPT',
        total_cost: Number(r.total_cost),
        cost_per_scoop: Number(r.cost_per_scoop),
      })),
      auditHistory,
    });
  } catch (err) {
    next(err);
  }
});

type VatTreatment = 'EXCLUSIVE' | 'INCLUSIVE' | 'EXEMPT';

function computeVatBreakdown(input: {
  vatTreatment: VatTreatment;
  vatRate?: number;
  subtotal?: number;
  totalCost?: number;
}) {
  const rate = input.vatTreatment === 'EXEMPT' ? 0 : Number(input.vatRate ?? 0.16);
  if (input.vatTreatment === 'EXCLUSIVE') {
    const sub = Number((input.subtotal ?? input.totalCost ?? 0).toFixed(2));
    const vat = Number((sub * rate).toFixed(2));
    const tot = Number((sub + vat).toFixed(2));
    return { subtotal: sub, vatRate: rate, vatAmount: vat, totalCost: tot };
  }
  if (input.vatTreatment === 'INCLUSIVE') {
    const tot = Number((input.totalCost ?? input.subtotal ?? 0).toFixed(2));
    const sub = Number((tot / (1 + rate)).toFixed(2));
    const vat = Number((tot - sub).toFixed(2));
    return { subtotal: sub, vatRate: rate, vatAmount: vat, totalCost: tot };
  }
  const tot = Number((input.totalCost ?? input.subtotal ?? 0).toFixed(2));
  return { subtotal: tot, vatRate: 0, vatAmount: 0, totalCost: tot };
}

const productStockPurchaseSchema = z
  .object({
    productId: z.string().uuid(),
    supplierId: z.string().uuid().nullable().optional(),
    packetsPurchased: z.number().finite().positive(),
    scoopsPerPacket: z.number().finite().positive().optional(),
    purchaseUnit: z.string().trim().min(1).max(32).optional(),
    subtotal: z.number().finite().min(0).optional(),
    totalCost: z.number().finite().min(0).optional(),
    vatTreatment: z.enum(['EXCLUSIVE', 'INCLUSIVE', 'EXEMPT']).default('EXEMPT'),
    vatRate: z.number().finite().min(0).max(1).optional(),
    purchaseDate: z.string().optional(),
    notes: z.string().trim().max(400).optional(),
    clientPurchaseId: z.string().uuid().optional(),
  })
  .refine((d) => d.subtotal !== undefined || d.totalCost !== undefined, {
    message: 'Either subtotal or totalCost is required',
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
    const vatCalc = computeVatBreakdown({
      vatTreatment: d.vatTreatment,
      vatRate: d.vatRate,
      subtotal: d.subtotal,
      totalCost: d.totalCost,
    });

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
        purchase_unit: string;
        is_active: boolean;
      }>(
        'SELECT id, name, flavour_id, scoops_per_packet, purchase_unit, is_active FROM products WHERE id = $1 FOR UPDATE',
        [d.productId]
      );
      const prod = prodRes.rows[0];
      if (!prod) return { status: 404, error: 'Product not found' };
      if (!prod.is_active) return { status: 400, error: `${prod.name} is archived and cannot be purchased` };

      const conversionRate = d.scoopsPerPacket ?? Number(prod.scoops_per_packet || 1);
      const totalScoopsReceived = Math.round(d.packetsPurchased * conversionRate);
      if (totalScoopsReceived <= 0) {
        return { status: 400, error: 'Total equivalent scoops must be at least 1' };
      }

      const costPerScoop = Number((vatCalc.totalCost / totalScoopsReceived).toFixed(4));
      const purchaseUnit = d.purchaseUnit || prod.purchase_unit || 'Packet';

      const insRes = await tx.query(
        `INSERT INTO product_purchases (
          product_id, supplier_id, packets_purchased, scoops_per_packet_snapshot, purchase_unit,
          total_scoops_received, subtotal, vat_rate, vat_amount, vat_treatment,
          total_cost, cost_per_scoop, purchase_date, notes, actor_id, client_purchase_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
        RETURNING *`,
        [
          prod.id,
          d.supplierId ?? null,
          d.packetsPurchased,
          conversionRate,
          purchaseUnit,
          totalScoopsReceived,
          vatCalc.subtotal,
          vatCalc.vatRate,
          vatCalc.vatAmount,
          d.vatTreatment,
          vatCalc.totalCost,
          costPerScoop,
          d.purchaseDate ? new Date(d.purchaseDate) : new Date(),
          d.notes ?? null,
          req.user!.id,
          d.clientPurchaseId ?? null,
        ]
      );

      const updProdRes = await tx.query<{ stock_units: number }>(
        `UPDATE products SET
          stock_units = stock_units + $1,
          scoops_per_packet = $2,
          purchase_unit = $3,
          last_purchase_cost = $4,
          updated_at = NOW()
         WHERE id = $5
         RETURNING stock_units`,
        [totalScoopsReceived, conversionRate, purchaseUnit, vatCalc.totalCost, prod.id]
      );

      await tx.query(
        `INSERT INTO product_stock_movements (
          product_id, flavour_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, actor_id
        ) VALUES ($1, $2, 'PURCHASE', $3, $4, 'product_purchase', $5, $6, $7)`,
        [
          prod.id,
          prod.flavour_id ?? null,
          totalScoopsReceived,
          Number(updProdRes.rows[0]?.stock_units ?? 0),
          insRes.rows[0].id,
          `Purchase ${d.packetsPurchased} ${purchaseUnit}(s)`,
          req.user!.id,
        ]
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
            purchase_unit: purchaseUnit,
            scoops_per_packet: conversionRate,
            total_scoops_received: totalScoopsReceived,
            subtotal: vatCalc.subtotal,
            vat_amount: vatCalc.vatAmount,
            vat_treatment: d.vatTreatment,
            total_cost: vatCalc.totalCost,
            cost_per_scoop: costPerScoop,
          },
          terminalId: req.terminalId,
        },
        tx
      );

      if (isHybridLocalEnabled()) {
        const clientPurchaseId = d.clientPurchaseId || crypto.randomUUID();
        await enqueueSyncOutbox(tx, 'PURCHASE', clientPurchaseId, {
          clientPurchaseId,
          productId: prod.id,
          supplierId: d.supplierId ?? null,
          packetsPurchased: d.packetsPurchased,
          scoopsPerPacket: conversionRate,
          purchaseUnit,
          subtotal: vatCalc.subtotal,
          vatRate: vatCalc.vatRate,
          vatTreatment: d.vatTreatment,
          purchaseDate: (d.purchaseDate ? new Date(d.purchaseDate) : new Date()).toISOString(),
          notes: d.notes ?? undefined,
          actorId: req.user!.id,
        });
      }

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
        subtotal: Number(p.subtotal ?? p.total_cost),
        vat_rate: Number(p.vat_rate ?? 0),
        vat_amount: Number(p.vat_amount ?? 0),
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

const editProductPurchaseSchema = z.object({
  productId: z.string().uuid().optional(),
  supplierId: z.string().uuid().nullable().optional(),
  packetsPurchased: z.number().finite().positive().optional(),
  scoopsPerPacket: z.number().finite().positive().optional(),
  purchaseUnit: z.string().trim().min(1).max(32).optional(),
  subtotal: z.number().finite().min(0).optional(),
  totalCost: z.number().finite().min(0).optional(),
  vatTreatment: z.enum(['EXCLUSIVE', 'INCLUSIVE', 'EXEMPT']).optional(),
  vatRate: z.number().finite().min(0).max(1).optional(),
  purchaseDate: z.string().optional(),
  notes: z.string().trim().max(400).nullable().optional(),
  editReason: z.string().trim().min(3).max(240),
  clientEditId: z.string().uuid().optional(),
});

purchasesRouter.patch('/product-stock/:id', async (req, res, next) => {
  try {
    if (!canManagePurchasing(req.user)) {
      res.status(403).json({ error: 'Not authorized to edit stock purchases' });
      return;
    }

    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid purchase ID' });
      return;
    }

    const parsed = editProductPurchaseSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Valid correction values and an edit reason (min 3 characters) are required',
        details: parsed.error.flatten(),
      });
      return;
    }

    const purchaseId = idCheck.data;
    const d = parsed.data;

    const outcome = await getDb().transaction(async (tx) => {
      if (d.clientEditId) {
        const dupEdit = await tx.query(
          'SELECT id FROM product_stock_movements WHERE idempotency_key = $1',
          [d.clientEditId]
        );
        if (dupEdit.rows[0]) {
          const curRes = await tx.query('SELECT * FROM product_purchases WHERE id = $1', [purchaseId]);
          return { status: 200, purchase: curRes.rows[0], deduplicated: true };
        }
      }

      const existingRes = await tx.query('SELECT * FROM product_purchases WHERE id = $1 FOR UPDATE', [
        purchaseId,
      ]);
      const orig = existingRes.rows[0];
      if (!orig) return { status: 404, error: 'Stock purchase record not found' };
      if ((orig.status || 'ACTIVE') === 'VOIDED') {
        return { status: 409, error: 'Cannot edit a deleted/voided purchase record' };
      }

      const targetProductId = d.productId ?? orig.product_id;
      const newPackets = d.packetsPurchased ?? Number(orig.packets_purchased);
      const newRate = d.scoopsPerPacket ?? Number(orig.scoops_per_packet_snapshot);
      const newTotalScoops = Math.round(newPackets * newRate);
      if (newTotalScoops <= 0) {
        return { status: 400, error: 'Total equivalent scoops must be at least 1' };
      }

      const oldTotalScoops = Number(orig.total_scoops_received);
      const oldProdRes = await tx.query<{
        id: string;
        name: string;
        flavour_id: string | null;
        stock_units: string;
        purchase_unit: string;
      }>('SELECT id, name, flavour_id, stock_units, purchase_unit FROM products WHERE id = $1 FOR UPDATE', [
        orig.product_id,
      ]);
      const oldProd = oldProdRes.rows[0];
      if (!oldProd) return { status: 404, error: 'Original product not found' };

      let newProd = oldProd;
      if (targetProductId !== orig.product_id) {
        const newProdRes = await tx.query<{
          id: string;
          name: string;
          flavour_id: string | null;
          stock_units: string;
          purchase_unit: string;
        }>('SELECT id, name, flavour_id, stock_units, purchase_unit FROM products WHERE id = $1 FOR UPDATE', [
          targetProductId,
        ]);
        if (!newProdRes.rows[0]) return { status: 404, error: 'Target product not found' };
        newProd = newProdRes.rows[0];

        if (Number(oldProd.stock_units) - oldTotalScoops < 0) {
          return {
            status: 400,
            error: `Cannot change product: ${oldProd.name} has already consumed part of this purchase.`,
          };
        }

        const oldUpdRes = await tx.query<{ stock_units: number }>(
          'UPDATE products SET stock_units = stock_units - $1, updated_at = NOW() WHERE id = $2 RETURNING stock_units',
          [oldTotalScoops, oldProd.id]
        );
        await tx.query(
          `INSERT INTO product_stock_movements (
            product_id, flavour_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, actor_id
          ) VALUES ($1, $2, 'PURCHASE_EDIT', $3, $4, 'product_purchase', $5, $6, $7)`,
          [
            oldProd.id,
            oldProd.flavour_id ?? null,
            -oldTotalScoops,
            Number(oldUpdRes.rows[0]?.stock_units ?? 0),
            purchaseId,
            d.editReason,
            req.user!.id,
          ]
        );
        if (oldProd.flavour_id) {
          await tx.query(
            'UPDATE flavours SET stock_units = GREATEST(0, stock_units - $1), updated_at = NOW() WHERE id = $2',
            [oldTotalScoops, oldProd.flavour_id]
          );
        }

        const newUpdRes = await tx.query<{ stock_units: number }>(
          'UPDATE products SET stock_units = stock_units + $1, updated_at = NOW() WHERE id = $2 RETURNING stock_units',
          [newTotalScoops, newProd.id]
        );
        await tx.query(
          `INSERT INTO product_stock_movements (
            product_id, flavour_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, idempotency_key, reason, actor_id
          ) VALUES ($1, $2, 'PURCHASE_EDIT', $3, $4, 'product_purchase', $5, $6, $7, $8)`,
          [
            newProd.id,
            newProd.flavour_id ?? null,
            newTotalScoops,
            Number(newUpdRes.rows[0]?.stock_units ?? 0),
            purchaseId,
            d.clientEditId ?? null,
            d.editReason,
            req.user!.id,
          ]
        );
        if (newProd.flavour_id) {
          await tx.query(
            'UPDATE flavours SET stock_units = stock_units + $1, updated_at = NOW() WHERE id = $2',
            [newTotalScoops, newProd.flavour_id]
          );
        }
      } else {
        const deltaScoops = newTotalScoops - oldTotalScoops;
        if (Number(oldProd.stock_units) + deltaScoops < 0) {
          return {
            status: 400,
            error: `Cannot reduce purchase by ${Math.abs(deltaScoops)} scoops: only ${oldProd.stock_units} scoops remain in stock (already partially consumed).`,
          };
        }
        if (deltaScoops !== 0) {
          const updProdRes = await tx.query<{ stock_units: number }>(
            'UPDATE products SET stock_units = stock_units + $1, updated_at = NOW() WHERE id = $2 RETURNING stock_units',
            [deltaScoops, oldProd.id]
          );
          await tx.query(
            `INSERT INTO product_stock_movements (
              product_id, flavour_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, idempotency_key, reason, actor_id
            ) VALUES ($1, $2, 'PURCHASE_EDIT', $3, $4, 'product_purchase', $5, $6, $7, $8)`,
            [
              oldProd.id,
              oldProd.flavour_id ?? null,
              deltaScoops,
              Number(updProdRes.rows[0]?.stock_units ?? 0),
              purchaseId,
              d.clientEditId ?? null,
              d.editReason,
              req.user!.id,
            ]
          );
          if (oldProd.flavour_id) {
            await tx.query(
              'UPDATE flavours SET stock_units = GREATEST(0, stock_units + $1), updated_at = NOW() WHERE id = $2',
              [deltaScoops, oldProd.flavour_id]
            );
          }
        }
      }

      const nextVatTreatment: VatTreatment =
        d.vatTreatment ?? (orig.vat_treatment as VatTreatment) ?? 'EXEMPT';
      const vatCalc = computeVatBreakdown({
        vatTreatment: nextVatTreatment,
        vatRate: d.vatRate ?? (orig.vat_rate !== undefined ? Number(orig.vat_rate) : 0.16),
        subtotal: d.subtotal ?? (d.totalCost === undefined ? Number(orig.subtotal ?? orig.total_cost) : undefined),
        totalCost: d.totalCost ?? (d.subtotal === undefined ? Number(orig.total_cost) : undefined),
      });
      const newCostPerScoop = Number((vatCalc.totalCost / newTotalScoops).toFixed(4));
      const newPurchaseUnit = d.purchaseUnit ?? orig.purchase_unit ?? newProd.purchase_unit ?? 'Packet';

      const updatedRes = await tx.query(
        `UPDATE product_purchases SET
          product_id = $1,
          supplier_id = $2,
          packets_purchased = $3,
          scoops_per_packet_snapshot = $4,
          purchase_unit = $5,
          total_scoops_received = $6,
          subtotal = $7,
          vat_rate = $8,
          vat_amount = $9,
          vat_treatment = $10,
          total_cost = $11,
          cost_per_scoop = $12,
          purchase_date = $13,
          notes = $14,
          edited_by = $15,
          edited_at = NOW(),
          edit_reason = $16
         WHERE id = $17
         RETURNING *`,
        [
          targetProductId,
          d.supplierId === undefined ? orig.supplier_id : d.supplierId,
          newPackets,
          newRate,
          newPurchaseUnit,
          newTotalScoops,
          vatCalc.subtotal,
          vatCalc.vatRate,
          vatCalc.vatAmount,
          nextVatTreatment,
          vatCalc.totalCost,
          newCostPerScoop,
          d.purchaseDate ? new Date(d.purchaseDate) : orig.purchase_date,
          d.notes === undefined ? orig.notes : d.notes,
          req.user!.id,
          d.editReason,
          purchaseId,
        ]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'PRODUCT_PURCHASE_EDITED',
          entityType: 'product_purchase',
          entityId: purchaseId,
          details: {
            edit_reason: d.editReason,
            before: {
              product_id: orig.product_id,
              packets_purchased: Number(orig.packets_purchased),
              scoops_per_packet: Number(orig.scoops_per_packet_snapshot),
              total_scoops_received: oldTotalScoops,
              subtotal: Number(orig.subtotal ?? orig.total_cost),
              vat_amount: Number(orig.vat_amount ?? 0),
              total_cost: Number(orig.total_cost),
            },
            after: {
              product_id: targetProductId,
              packets_purchased: newPackets,
              scoops_per_packet: newRate,
              total_scoops_received: newTotalScoops,
              subtotal: vatCalc.subtotal,
              vat_amount: vatCalc.vatAmount,
              total_cost: vatCalc.totalCost,
            },
          },
          terminalId: req.terminalId,
        },
        tx
      );

      return { status: 200, purchase: updatedRes.rows[0] };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    const p = outcome.purchase;
    res.json({
      purchase: {
        ...p,
        packets_purchased: Number(p.packets_purchased),
        scoops_per_packet_snapshot: Number(p.scoops_per_packet_snapshot),
        total_scoops_received: Number(p.total_scoops_received),
        subtotal: Number(p.subtotal ?? p.total_cost),
        vat_rate: Number(p.vat_rate ?? 0),
        vat_amount: Number(p.vat_amount ?? 0),
        total_cost: Number(p.total_cost),
        cost_per_scoop: Number(p.cost_per_scoop),
      },
    });
  } catch (err) {
    console.error('Stock purchase edit failed:', err);
    res.status(500).json({ error: 'Database error while updating stock purchase. No stock was altered.' });
  }
});

const deleteProductPurchaseSchema = z.object({
  reason: z.string().trim().min(3, 'Deletion reason (at least 3 characters) is required').max(300),
});

purchasesRouter.delete('/product-stock/:id', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid purchase ID' });
      return;
    }
    const parsed = deleteProductPurchaseSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'A deletion reason (at least 3 characters) is required' });
      return;
    }

    const purchaseId = idCheck.data;
    const reason = parsed.data.reason;

    const outcome = await getDb().transaction(async (tx) => {
      const origRes = await tx.query<{
        id: string;
        product_id: string;
        supplier_id: string | null;
        total_scoops_received: number;
        total_cost: string;
        status: string;
        purchase_date: string;
      }>(
        `SELECT id, product_id, supplier_id, total_scoops_received, total_cost,
                COALESCE(status, 'ACTIVE') AS status, purchase_date
         FROM product_purchases
         WHERE id = $1
         FOR UPDATE`,
        [purchaseId]
      );
      const orig = origRes.rows[0];
      if (!orig) {
        return { status: 404 as const, error: 'Purchase record not found' };
      }
      if (orig.status === 'VOIDED') {
        return { status: 409 as const, error: 'This purchase record has already been deleted/voided.' };
      }

      const prodRes = await tx.query<{
        id: string;
        name: string;
        flavour_id: string | null;
        stock_units: number;
        consumption_unit: string | null;
      }>(
        'SELECT id, name, flavour_id, stock_units, consumption_unit FROM products WHERE id = $1 FOR UPDATE',
        [orig.product_id]
      );
      const prod = prodRes.rows[0];
      if (!prod) {
        return { status: 404 as const, error: 'Associated product not found' };
      }

      const qtyToReverse = Number(orig.total_scoops_received || 0);
      const unitLabel = prod.consumption_unit || 'Scoop';
      if (Number(prod.stock_units) < qtyToReverse) {
        return {
          status: 400 as const,
          error: `Cannot delete purchase: ${prod.name} currently has ${prod.stock_units} ${unitLabel}(s) in stock, which is less than the ${qtyToReverse} ${unitLabel}(s) originally added by this purchase (some stock has already been sold or adjusted).`,
        };
      }

      // Verify movement-level ledger traceability & running balance safety across subsequent sales/purchases/edits/adjustments
      const purMovRes = await tx.query<{ id: string; created_at: string }>(
        `SELECT id, created_at
         FROM product_stock_movements
         WHERE product_id = $1
           AND reference_type = 'product_purchase'
           AND reference_id = $2
           AND movement_type IN ('PURCHASE', 'PURCHASE_EDIT')
         ORDER BY created_at ASC, id ASC
         LIMIT 1`,
        [prod.id, purchaseId]
      );
      const purMov = purMovRes.rows[0];
      if (!purMov) {
        return {
          status: 400 as const,
          error: `Cannot delete purchase: movement-level stock traceability is unavailable for this historical purchase of ${prod.name}.`,
        };
      }

      const subsequentMovsRes = await tx.query<{
        id: string;
        movement_type: string;
        reference_type: string | null;
        reference_id: string | null;
        quantity_delta: number;
        balance_after: number;
      }>(
        `SELECT id, movement_type, reference_type, reference_id, quantity_delta, balance_after
         FROM product_stock_movements
         WHERE product_id = $1
           AND (created_at > $2 OR (created_at = $2 AND id >= $3))
         ORDER BY created_at ASC, id ASC`,
        [prod.id, purMov.created_at, purMov.id]
      );
      let removedFromPurchaseSoFar = 0;
      for (const m of subsequentMovsRes.rows) {
        if (m.reference_type === 'product_purchase' && m.reference_id === purchaseId) {
          removedFromPurchaseSoFar += Number(m.quantity_delta);
        } else if (m.movement_type === 'MANUAL_ADJUSTMENT') {
          return {
            status: 400 as const,
            error: `Cannot delete purchase: a manual stock adjustment occurred for ${prod.name} after this purchase, making exact reversal unsafe.`,
          };
        }
        const simulatedBalance = Number(m.balance_after) - removedFromPurchaseSoFar;
        if (simulatedBalance < 0) {
          return {
            status: 400 as const,
            error: `Cannot delete purchase: subsequent sales or stock movements consumed stock added by this purchase (projected balance would drop to ${simulatedBalance} ${unitLabel}(s)).`,
          };
        }
      }

      if (prod.flavour_id) {
        const flavRes = await tx.query<{ id: string; stock_units: number }>(
          'SELECT id, stock_units FROM flavours WHERE id = $1 FOR UPDATE',
          [prod.flavour_id]
        );
        if (flavRes.rows[0] && Number(flavRes.rows[0].stock_units) < qtyToReverse) {
          return {
            status: 400 as const,
            error: `Cannot delete purchase: remaining flavour stock (${flavRes.rows[0].stock_units}) is less than ${qtyToReverse} ${unitLabel}(s) originally added.`,
          };
        }
        await tx.query(
          'UPDATE flavours SET stock_units = stock_units - $1, updated_at = NOW() WHERE id = $2',
          [qtyToReverse, prod.flavour_id]
        );
      }

      const revProdRes = await tx.query<{ stock_units: number }>(
        'UPDATE products SET stock_units = stock_units - $1, updated_at = NOW() WHERE id = $2 RETURNING stock_units',
        [qtyToReverse, prod.id]
      );

      await tx.query(
        `INSERT INTO product_stock_movements (
          product_id, flavour_id, movement_type, quantity_delta, balance_after, reference_type, reference_id, reason, actor_id
        ) VALUES ($1, $2, 'PURCHASE_REVERSAL', $3, $4, 'product_purchase', $5, $6, $7)`,
        [
          prod.id,
          prod.flavour_id ?? null,
          -qtyToReverse,
          Number(revProdRes.rows[0]?.stock_units ?? 0),
          purchaseId,
          reason,
          req.user!.id,
        ]
      );

      await tx.query(
        `UPDATE product_purchases
         SET status = 'VOIDED', deleted_at = NOW(), deleted_by = $1, delete_reason = $2
         WHERE id = $3`,
        [req.user!.id, reason, purchaseId]
      );

      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'PRODUCT_PURCHASE_DELETED',
          entityType: 'product_purchase',
          entityId: purchaseId,
          details: {
            product_id: prod.id,
            product_name: prod.name,
            reversed_qty: qtyToReverse,
            unit: unitLabel,
            total_cost: Number(orig.total_cost),
            reason,
          },
          terminalId: req.terminalId,
        },
        tx
      );

      return {
        status: 200 as const,
        reversedQty: qtyToReverse,
        unit: unitLabel,
        productName: prod.name,
      };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }

    res.json({
      message: `Purchase reversed (-${outcome.reversedQty} ${outcome.unit}(s) from ${outcome.productName}) and archived in audit trail.`,
      reversedQty: outcome.reversedQty,
      unit: outcome.unit,
    });
  } catch (err) {
    next(err);
  }
});
