import { Router } from 'express';
import { getDb, isSqliteDb } from '../db/pool.js';
import { periodExpr } from '../db/sqlDialect.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { escapeCsvCell, parseDateQueryParam } from '../utils/validation.js';

export const reportsRouter = Router();

reportsRouter.use(requireAuth);

async function buildSalesReport(from: string | null, to: string | null, cashierOnlyId: string | null) {
  const params: any[] = [];
  const dateConditions: string[] = [];
  if (from) {
    params.push(from);
    dateConditions.push(`s.sold_at >= $${params.length}::timestamptz`);
  }
  if (to) {
    params.push(to);
    dateConditions.push(`s.sold_at <= $${params.length}::timestamptz`);
  }

  const dateFilter = dateConditions.length > 0 ? `AND ${dateConditions.join(' AND ')}` : '';
  const db = getDb();

  const cashierParams = cashierOnlyId ? [...params, cashierOnlyId] : params;
  const cashierSalesFilter = cashierOnlyId ? `AND s.cashier_id = $${cashierParams.length}` : '';
  const cashierUserFilter = cashierOnlyId ? `AND u.id = $${cashierParams.length}` : '';

  const settlementDateFilter = dateFilter.replace(/s\.sold_at/g, 'ihs.settled_at');
  const expDateFilter = dateFilter.replace(/s\.sold_at/g, 'de.submitted_at');
  const purDateFilter = dateFilter.replace(/s\.sold_at/g, 'pp.purchase_date');

  const [
    summaryRes,
    paymentTotalsRes,
    inHouseSettleTotalsRes,
    expenditureTotalsRes,
    expendituresByCategoryRes,
    dailyExpendituresRes,
    purchaseTotalsRes,
    dailyRes,
    weeklyRes,
    monthlyRes,
    productRevRes,
    flavourPerfRes,
    toppingsPerfRes,
    cashierPerfRes,
    paymentBreakdownRes,
    productStockRes,
    purchaseByProductRes,
    allProductsStockRes,
    ledgerByProductRes,
    legacyActivityRes,
  ] = await Promise.all([
    db.query(
      `SELECT
         COUNT(*) FILTER (WHERE s.status = 'COMPLETED')::int AS completed_orders,
         COALESCE(SUM(s.subtotal) FILTER (WHERE s.status = 'COMPLETED'), 0)::float AS gross_sales,
         COALESCE(SUM(s.total_amount) FILTER (WHERE s.status = 'COMPLETED'), 0)::float AS gross_revenue,
         COALESCE(SUM(s.total_amount) FILTER (
           WHERE s.status = 'COMPLETED'
             AND NOT EXISTS (SELECT 1 FROM payments ip WHERE ip.sale_id = s.id AND ip.method = 'IN_HOUSE')
         ), 0)::float AS normal_sales_value,
         COALESCE(SUM(s.discount_amount) FILTER (WHERE s.status = 'COMPLETED'), 0)::float AS total_discounts,
         COUNT(*) FILTER (WHERE s.status = 'REFUNDED')::int AS refunded_orders,
         COALESCE(SUM(s.total_amount) FILTER (WHERE s.status = 'REFUNDED'), 0)::float AS refunded_amount,
         COUNT(*) FILTER (WHERE s.status = 'PENDING_PAYMENT')::int AS pending_orders,
         COALESCE(SUM(s.total_amount) FILTER (WHERE s.status = 'PENDING_PAYMENT'), 0)::float AS pending_amount
       FROM sales s
       WHERE 1=1 ${dateFilter} ${cashierSalesFilter}`,
      cashierParams
    ),
    db.query(
      `SELECT
         COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'CASH' AND p.status = 'PAID' AND s.status != 'REFUNDED'), 0)::float AS actual_cash_collected,
         COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'MPESA' AND p.status = 'PAID' AND s.status != 'REFUNDED'), 0)::float AS actual_mpesa_collected,
         COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'MPESA' AND p.status != 'PAID' AND s.status != 'REFUNDED'), 0)::float AS unconfirmed_mpesa_amount,
         COUNT(*) FILTER (WHERE p.method = 'MPESA' AND p.status != 'PAID' AND s.status != 'REFUNDED')::int AS unconfirmed_mpesa_count,
         COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'CARD' AND p.status = 'PAID' AND s.status != 'REFUNDED'), 0)::float AS other_collections,
         COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'IN_HOUSE' AND s.status != 'REFUNDED'), 0)::float AS in_house_consumption_value,
         COALESCE(SUM(p.in_house_amount_paid) FILTER (WHERE p.method = 'IN_HOUSE' AND s.status != 'REFUNDED'), 0)::float AS in_house_amount_paid,
         COALESCE(SUM(GREATEST(p.amount - p.in_house_amount_paid, 0)) FILTER (WHERE p.method = 'IN_HOUSE' AND s.status != 'REFUNDED'), 0)::float AS in_house_outstanding_value
       FROM payments p
       JOIN sales s ON s.id = p.sale_id
       WHERE 1=1 ${dateFilter} ${cashierSalesFilter}`,
      cashierParams
    ),
    db.query(
      `SELECT
         COALESCE(SUM(ihs.amount) FILTER (WHERE ihs.settled_method = 'CASH' AND s.status != 'REFUNDED'), 0)::float AS settled_cash,
         COALESCE(SUM(ihs.amount) FILTER (WHERE ihs.settled_method = 'MPESA' AND s.status != 'REFUNDED'), 0)::float AS settled_mpesa
       FROM in_house_settlements ihs
       JOIN sales s ON s.id = ihs.sale_id
       WHERE 1=1 ${settlementDateFilter} ${cashierSalesFilter}`,
      cashierParams
    ),
    cashierOnlyId
      ? Promise.resolve({
          rows: [
            {
              approved_expenditure_total: 0,
              pending_expenditure_total: 0,
              rejected_expenditure_total: 0,
            },
          ],
        })
      : db.query(
          `SELECT
             COALESCE(SUM(de.total_cost) FILTER (WHERE de.status = 'APPROVED'), 0)::float AS approved_expenditure_total,
             COALESCE(SUM(de.total_cost) FILTER (WHERE de.status = 'PENDING_APPROVAL'), 0)::float AS pending_expenditure_total,
             COALESCE(SUM(de.total_cost) FILTER (WHERE de.status = 'REJECTED'), 0)::float AS rejected_expenditure_total
           FROM daily_expenditures de
           WHERE 1=1 ${expDateFilter}`,
          params
        ),
    cashierOnlyId
      ? Promise.resolve({ rows: [] as any[] })
      : db.query(
          `SELECT de.category,
                  COALESCE(SUM(de.total_cost) FILTER (WHERE de.status = 'APPROVED'), 0)::float AS approved_total,
                  COUNT(*) FILTER (WHERE de.status = 'APPROVED')::int AS approved_count,
                  COALESCE(SUM(de.total_cost) FILTER (WHERE de.status = 'PENDING_APPROVAL'), 0)::float AS pending_total,
                  COUNT(*) FILTER (WHERE de.status = 'PENDING_APPROVAL')::int AS pending_count
           FROM daily_expenditures de
           WHERE de.status IN ('APPROVED', 'PENDING_APPROVAL') ${expDateFilter}
           GROUP BY de.category
           ORDER BY approved_total DESC, pending_total DESC, de.category ASC`,
          params
        ),
    cashierOnlyId
      ? Promise.resolve({ rows: [] as any[] })
      : db.query(
          `SELECT ${periodExpr('de.submitted_at', 'day', isSqliteDb(db))} AS period,
                  COALESCE(SUM(de.total_cost) FILTER (WHERE de.status = 'APPROVED'), 0)::float AS approved_total,
                  COUNT(*) FILTER (WHERE de.status = 'APPROVED')::int AS approved_count,
                  COALESCE(SUM(de.total_cost) FILTER (WHERE de.status = 'PENDING_APPROVAL'), 0)::float AS pending_total,
                  COUNT(*) FILTER (WHERE de.status = 'PENDING_APPROVAL')::int AS pending_count
           FROM daily_expenditures de
           WHERE de.status IN ('APPROVED', 'PENDING_APPROVAL') ${expDateFilter}
           GROUP BY 1
           ORDER BY 1 DESC
           LIMIT 30`,
          params
        ),
    cashierOnlyId
      ? Promise.resolve({
          rows: [
            {
              stock_purchase_subtotal: 0,
              stock_purchase_vat: 0,
              stock_purchase_total: 0,
            },
          ],
        })
      : db.query(
          `SELECT
             COALESCE(SUM(COALESCE(NULLIF(pp.subtotal, 0), pp.total_cost)), 0)::float AS stock_purchase_subtotal,
             COALESCE(SUM(pp.vat_amount), 0)::float AS stock_purchase_vat,
             COALESCE(SUM(pp.total_cost), 0)::float AS stock_purchase_total
           FROM product_purchases pp
           WHERE COALESCE(pp.status, 'ACTIVE') = 'ACTIVE' ${purDateFilter}`,
          params
        ),
    db.query(
      `SELECT ${periodExpr('s.sold_at', 'day', isSqliteDb(db))} AS period,
              COUNT(*)::int AS orders,
              COALESCE(SUM(s.total_amount), 0)::float AS revenue
       FROM sales s
       WHERE s.status = 'COMPLETED' ${dateFilter} ${cashierSalesFilter}
       GROUP BY 1 ORDER BY 1 DESC LIMIT 30`,
      cashierParams
    ),
    db.query(
      `SELECT ${periodExpr('s.sold_at', 'week', isSqliteDb(db))} AS period,
              COUNT(*)::int AS orders,
              COALESCE(SUM(s.total_amount), 0)::float AS revenue
       FROM sales s
       WHERE s.status = 'COMPLETED' ${dateFilter} ${cashierSalesFilter}
       GROUP BY 1 ORDER BY 1 DESC LIMIT 12`,
      cashierParams
    ),
    db.query(
      `SELECT ${periodExpr('s.sold_at', 'month', isSqliteDb(db))} AS period,
              COUNT(*)::int AS orders,
              COALESCE(SUM(s.total_amount), 0)::float AS revenue
       FROM sales s
       WHERE s.status = 'COMPLETED' ${dateFilter} ${cashierSalesFilter}
       GROUP BY 1 ORDER BY 1 DESC LIMIT 12`,
      cashierParams
    ),
    db.query(
      `SELECT si.product_name_snapshot AS product_name,
              si.category_name_snapshot AS category_name,
              SUM(si.quantity)::int AS quantity_sold,
              COALESCE(SUM(si.line_total), 0)::float AS revenue
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       WHERE s.status = 'COMPLETED' ${dateFilter} ${cashierSalesFilter}
       GROUP BY si.product_name_snapshot, si.category_name_snapshot
       ORDER BY revenue DESC`,
      cashierParams
    ),
    db.query(
      `SELECT f.id AS flavour_id,
              f.name AS flavour_name,
              f.stock_units::int AS current_stock,
              COALESCE(SUM(si.quantity) FILTER (WHERE s.status = 'COMPLETED'), 0)::int AS quantity_sold,
              COALESCE(SUM(si.line_total) FILTER (WHERE s.status = 'COMPLETED'), 0)::float AS revenue
       FROM flavours f
       LEFT JOIN sale_items si ON si.flavour_id = f.id
       LEFT JOIN sales s ON s.id = si.sale_id ${dateFilter} ${cashierSalesFilter}
       GROUP BY f.id, f.name, f.stock_units
       ORDER BY quantity_sold DESC, revenue DESC, f.name ASC`,
      cashierParams
    ),
    db.query(
      `SELECT CASE WHEN si.has_toppings THEN 'With Toppings' ELSE 'Plain' END AS variant,
              SUM(si.quantity)::int AS quantity_sold,
              COALESCE(SUM(si.line_total), 0)::float AS revenue
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       WHERE s.status = 'COMPLETED' ${dateFilter} ${cashierSalesFilter}
       GROUP BY 1
       ORDER BY revenue DESC`,
      cashierParams
    ),
    db.query(
      `SELECT u.id AS cashier_id,
              u.full_name AS cashier_name,
              u.username,
              COUNT(DISTINCT s.id)::int AS orders,
              COALESCE(SUM(s.total_amount), 0)::float AS revenue,
              COALESCE(SUM(s.discount_amount), 0)::float AS discounts_issued
       FROM users u
       LEFT JOIN sales s ON s.cashier_id = u.id AND s.status = 'COMPLETED' ${dateFilter}
       WHERE u.is_active = TRUE ${cashierUserFilter}
       GROUP BY u.id, u.full_name, u.username
       ORDER BY revenue DESC`,
      cashierParams
    ),
    db.query(
      `SELECT p.method,
              p.status,
              COUNT(*)::int AS count,
              COALESCE(SUM(p.amount), 0)::float AS total_amount
       FROM payments p
       JOIN sales s ON s.id = p.sale_id
       WHERE 1=1 ${dateFilter} ${cashierSalesFilter}
       GROUP BY p.method, p.status
       ORDER BY p.method, p.status`,
      cashierParams
    ),
    db.query(
      `SELECT p.id AS product_id, p.name AS product_name, c.name AS category_name,
              p.stock_units::int AS current_stock, p.low_stock_threshold::int,
              p.scoops_per_packet::float, p.purchase_unit, p.consumption_unit,
              COALESCE(SUM(si.quantity) FILTER (WHERE s.status = 'COMPLETED'), 0)::int AS qty_sold,
              COALESCE(SUM(si.quantity) FILTER (WHERE s.status != 'REFUNDED'), 0)::int AS total_sold_deducted
       FROM products p
       JOIN categories c ON c.id = p.category_id
       LEFT JOIN sale_items si ON si.product_id = p.id
       LEFT JOIN sales s ON s.id = si.sale_id ${dateFilter}
       WHERE p.is_active = TRUE
       GROUP BY p.id, p.name, c.name, p.stock_units, p.low_stock_threshold, p.scoops_per_packet, p.purchase_unit, p.consumption_unit
       ORDER BY qty_sold DESC, p.name ASC`,
      params
    ),
    db.query<{ product_id: string; purchased_qty: number }>(
      `SELECT pp.product_id, COALESCE(SUM(pp.total_scoops_received), 0)::int AS purchased_qty
       FROM product_purchases pp
       WHERE COALESCE(pp.status, 'ACTIVE') = 'ACTIVE' ${purDateFilter}
       GROUP BY pp.product_id`,
      params
    ),
    db.query<{
      product_id: string;
      product_name: string;
      category_name: string;
      current_stock: number;
      low_stock_threshold: number;
      scoops_per_packet: number;
      purchase_unit: string;
      consumption_unit: string;
      is_active: boolean;
    }>(
      `SELECT p.id AS product_id, p.name AS product_name, c.name AS category_name,
              p.stock_units::int AS current_stock, p.low_stock_threshold::int,
              p.scoops_per_packet::float, p.purchase_unit, p.consumption_unit, p.is_active
       FROM products p
       JOIN categories c ON c.id = p.category_id
       ORDER BY c.sort_order ASC, p.name ASC`
    ),
    db.query<{
      product_id: string;
      total_movements: number;
      after_delta: number;
      period_purchased: number;
      period_sold: number;
      period_adjustments: number;
    }>(
      `SELECT m.product_id,
              COUNT(*)::int AS total_movements,
              COALESCE(SUM(m.quantity_delta) FILTER (WHERE $2::timestamptz IS NOT NULL AND m.created_at > $2::timestamptz), 0)::int AS after_delta,
              COALESCE(SUM(m.quantity_delta) FILTER (
                WHERE m.movement_type IN ('PURCHASE', 'PURCHASE_EDIT', 'PURCHASE_REVERSAL')
                  AND ($1::timestamptz IS NULL OR m.created_at >= $1::timestamptz)
                  AND ($2::timestamptz IS NULL OR m.created_at <= $2::timestamptz)
              ), 0)::int AS period_purchased,
              (-1 * COALESCE(SUM(m.quantity_delta) FILTER (
                WHERE m.movement_type IN ('SALE', 'REFUND')
                  AND ($1::timestamptz IS NULL OR m.created_at >= $1::timestamptz)
                  AND ($2::timestamptz IS NULL OR m.created_at <= $2::timestamptz)
              ), 0))::int AS period_sold,
              COALESCE(SUM(m.quantity_delta) FILTER (
                WHERE m.movement_type = 'MANUAL_ADJUSTMENT'
                  AND ($1::timestamptz IS NULL OR m.created_at >= $1::timestamptz)
                  AND ($2::timestamptz IS NULL OR m.created_at <= $2::timestamptz)
              ), 0)::int AS period_adjustments
       FROM product_stock_movements m
       GROUP BY m.product_id`,
      [from, to]
    ),
    db.query<{
      product_id: string;
      all_time_sales: number;
      all_time_purchases: number;
      period_sales: number;
    }>(
      `SELECT p.id AS product_id,
              (SELECT COUNT(*)::int FROM sale_items si WHERE si.product_id = p.id) AS all_time_sales,
              (SELECT COUNT(*)::int FROM product_purchases pp WHERE pp.product_id = p.id AND COALESCE(pp.status, 'ACTIVE') = 'ACTIVE') AS all_time_purchases,
              (SELECT COALESCE(SUM(si.quantity), 0)::int
               FROM sale_items si
               JOIN sales s ON s.id = si.sale_id
               WHERE si.product_id = p.id AND s.status != 'REFUNDED'
                 AND ($1::timestamptz IS NULL OR s.sold_at >= $1::timestamptz)
                 AND ($2::timestamptz IS NULL OR s.sold_at <= $2::timestamptz)
              ) AS period_sales
       FROM products p`,
      [from, to]
    ),
  ]);

  const rawSummary = summaryRes.rows[0];
  const payTotals = paymentTotalsRes.rows[0];
  const ihSettleTotals = inHouseSettleTotalsRes.rows[0];
  const expTotals = expenditureTotalsRes.rows[0];
  const purTotals = purchaseTotalsRes.rows[0];
  const actualCashCollected = Number(
    (payTotals.actual_cash_collected + ihSettleTotals.settled_cash).toFixed(2)
  );
  const actualMpesaCollected = Number(
    (payTotals.actual_mpesa_collected + ihSettleTotals.settled_mpesa).toFixed(2)
  );
  const actualMoneyCollected = Number(
    (actualCashCollected + actualMpesaCollected + payTotals.other_collections).toFixed(2)
  );
  const approvedExpenditureTotal = Number(expTotals.approved_expenditure_total || 0);
  const netCashAfterExpenditures = Number(
    (actualMoneyCollected - approvedExpenditureTotal).toFixed(2)
  );
  const completedOrders = Number(rawSummary.completed_orders || 0);
  const netSales = Number(rawSummary.gross_revenue || 0);
  const avgTx = completedOrders > 0 ? Number((netSales / completedOrders).toFixed(2)) : 0;

  const totalFlavourQty = flavourPerfRes.rows.reduce((s, r) => s + Number(r.quantity_sold), 0);
  const allFlavours = flavourPerfRes.rows.map((f) => ({
    ...f,
    in_stock: Number(f.current_stock) > 0,
    percentage_contribution:
      totalFlavourQty > 0 ? Number(((Number(f.quantity_sold) / totalFlavourQty) * 100).toFixed(1)) : 0,
  }));

  const bestSellingFlavours = [...allFlavours]
    .sort((a, b) => b.quantity_sold - a.quantity_sold || b.revenue - a.revenue)
    .slice(0, 5);

  // Exclude flavours that are out of stock so unavailable items aren't confused with low demand
  const leastSellingFlavours = [...allFlavours]
    .filter((f) => f.in_stock)
    .sort((a, b) => a.quantity_sold - b.quantity_sold || a.revenue - b.revenue)
    .slice(0, 5);

  const periodDays =
    from && to
      ? Math.max(1, Math.ceil((new Date(to).getTime() - new Date(from).getTime()) / 86400000))
      : Math.max(1, dailyRes.rows.length || 1);
  const isPreliminary = completedOrders < 5;

  const stockRecommendations = productStockRes.rows
    .map((p) => {
      const dailyVelocity = Number((p.qty_sold / periodDays).toFixed(2));
      const target7DayStock = Math.max(p.low_stock_threshold * 2, Math.ceil(dailyVelocity * 7));
      const deficit = target7DayStock - p.current_stock;
      const shouldRestock = p.current_stock <= p.low_stock_threshold || (p.qty_sold > 0 && deficit > 0);
      if (!shouldRestock) return null;

      const suggestedScoops = Math.max(deficit, p.low_stock_threshold);
      const scoopsPerPkt = Number(p.scoops_per_packet || 1);
      const suggestedPackets = Math.ceil(suggestedScoops / scoopsPerPkt);
      const priority =
        p.current_stock <= 0 || p.current_stock <= Math.ceil(dailyVelocity * 2)
          ? 'HIGH'
          : p.current_stock <= p.low_stock_threshold
          ? 'MEDIUM'
          : 'LOW';

      return {
        product_id: p.product_id,
        product_name: p.product_name,
        category_name: p.category_name,
        qty_sold: p.qty_sold,
        daily_velocity: dailyVelocity,
        current_stock_status: p.current_stock > 0 ? 'IN STOCK' : 'OUT OF STOCK',
        current_stock: p.current_stock,
        priority,
        suggested_scoops: suggestedScoops,
        suggested_packets: suggestedPackets,
        purchase_unit: p.purchase_unit,
        consumption_unit: p.consumption_unit,
      };
    })
    .filter(Boolean);

  const purchasedByProduct = new Map<string, number>();
  for (const row of purchaseByProductRes.rows) {
    purchasedByProduct.set(row.product_id, Number(row.purchased_qty || 0));
  }

  const ledgerMap = new Map<
    string,
    {
      total_movements: number;
      after_delta: number;
      period_purchased: number;
      period_sold: number;
      period_adjustments: number;
    }
  >();
  for (const row of ledgerByProductRes.rows) {
    ledgerMap.set(row.product_id, row);
  }

  const legacyMap = new Map<
    string,
    { all_time_sales: number; all_time_purchases: number; period_sales: number }
  >();
  for (const row of legacyActivityRes.rows) {
    legacyMap.set(row.product_id, row);
  }

  const computeStockStatus = (closing: number, threshold: number) => {
    if (closing <= 0) return 'OUT OF STOCK';
    if (closing <= threshold) return 'LOW STOCK';
    return 'IN STOCK';
  };

  const stockBalance = allProductsStockRes.rows
    .map((p) => {
      const ledger = ledgerMap.get(p.product_id);
      const legacy = legacyMap.get(p.product_id);
      const liveStock = Number(p.current_stock || 0);
      const threshold = Number(p.low_stock_threshold || 0);

      let closingStock = liveStock;
      let purchasedQty = 0;
      let soldQty = 0;
      let adjustments = 0;
      let openingStock: number | null = liveStock;
      let reconstructionStatus: 'COMPLETE' | 'INCOMPLETE_HISTORY' = 'COMPLETE';
      let reconstructionNote: string | null = null;

      if (ledger && ledger.total_movements > 0) {
        closingStock = to ? Math.max(0, liveStock - Number(ledger.after_delta || 0)) : liveStock;
        purchasedQty = Number(ledger.period_purchased || 0);
        soldQty = Number(ledger.period_sold || 0);
        adjustments = Number(ledger.period_adjustments || 0);
        openingStock = closingStock - purchasedQty + soldQty - adjustments;
        if (openingStock < 0) {
          openingStock = null;
          reconstructionStatus = 'INCOMPLETE_HISTORY';
          reconstructionNote = 'Pre-ledger opening balance missing; opening stock cannot be verified.';
        }
      } else if (legacy && (legacy.all_time_sales > 0 || legacy.all_time_purchases > 0)) {
        purchasedQty = purchasedByProduct.get(p.product_id) ?? 0;
        soldQty = Number(legacy.period_sales || 0);
        closingStock = liveStock;
        openingStock = null;
        adjustments = 0;
        reconstructionStatus = 'INCOMPLETE_HISTORY';
        reconstructionNote =
          'Pre-ledger historical purchases/sales lack movement-level entries; opening stock and point-in-time adjustments cannot be reconstructed.';
      }

      const hasPeriodActivity =
        purchasedQty !== 0 || soldQty !== 0 || adjustments !== 0 || closingStock > 0;
      if (!p.is_active && !hasPeriodActivity) {
        return null;
      }

      return {
        product_id: p.product_id,
        product_name: p.product_name,
        category_name: p.category_name,
        unit: p.consumption_unit || 'Scoop',
        purchase_unit: p.purchase_unit || 'Packet',
        scoops_per_packet: Number(p.scoops_per_packet || 1),
        opening_stock: openingStock,
        purchased_qty: purchasedQty,
        sold_qty: soldQty,
        adjustments,
        closing_stock: closingStock,
        low_stock_threshold: threshold,
        is_active: p.is_active,
        status: computeStockStatus(closingStock, threshold),
        reconstruction_status: reconstructionStatus,
        reconstruction_note: reconstructionNote,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  const salesPerCashier = cashierOnlyId
    ? cashierPerfRes.rows.filter((c) => c.cashier_id === cashierOnlyId)
    : cashierPerfRes.rows;

  return {
    summary: {
      ...rawSummary,
      net_sales: netSales,
      normal_sales_value: Number(rawSummary.normal_sales_value || 0),
      average_transaction_value: avgTx,
      actual_cash_collected: actualCashCollected,
      actual_mpesa_collected: actualMpesaCollected,
      other_collections: payTotals.other_collections,
      actual_money_collected: actualMoneyCollected,
      in_house_consumption_value: payTotals.in_house_consumption_value,
      in_house_amount_paid: payTotals.in_house_amount_paid,
      in_house_outstanding_value: payTotals.in_house_outstanding_value,
      unconfirmed_mpesa_amount: payTotals.unconfirmed_mpesa_amount,
      unconfirmed_mpesa_count: payTotals.unconfirmed_mpesa_count,
      approved_expenditure_total: expTotals.approved_expenditure_total,
      pending_expenditure_total: expTotals.pending_expenditure_total,
      rejected_expenditure_total: expTotals.rejected_expenditure_total,
      net_cash_after_expenditures: cashierOnlyId ? null : netCashAfterExpenditures,
      stock_purchase_subtotal: purTotals.stock_purchase_subtotal,
      stock_purchase_vat: purTotals.stock_purchase_vat,
      stock_purchase_total: purTotals.stock_purchase_total,
    },
    expendituresByCategory: cashierOnlyId ? [] : expendituresByCategoryRes.rows,
    dailyExpenditures: cashierOnlyId ? [] : dailyExpendituresRes.rows,
    dailySales: dailyRes.rows,
    weeklySales: weeklyRes.rows,
    monthlySales: monthlyRes.rows,
    revenuePerProduct: productRevRes.rows,
    flavourPerformance: allFlavours,
    bestSellingFlavours,
    leastSellingFlavours,
    plainVsToppings: toppingsPerfRes.rows,
    salesPerCashier,
    paymentBreakdown: paymentBreakdownRes.rows,
    stockRecommendations: cashierOnlyId ? [] : stockRecommendations,
    stockBalance: cashierOnlyId ? [] : stockBalance,
    recommendationsPreliminary: isPreliminary,
  };
}

reportsRouter.get('/cashier', requireRole('ADMIN', 'MANAGER', 'CASHIER'), async (req, res, next) => {
  try {
    const fromCheck = parseDateQueryParam(req.query.from, 'from');
    const toCheck = parseDateQueryParam(req.query.to, 'to');
    if (!fromCheck.ok || !toCheck.ok) {
      res.status(400).json({ error: !fromCheck.ok ? fromCheck.error : (!toCheck.ok ? toCheck.error : 'Invalid date') });
      return;
    }
    const cashierOnlyId = req.user!.role === 'CASHIER' ? req.user!.id : null;
    const report = await buildSalesReport(fromCheck.value, toCheck.value, cashierOnlyId);
    res.json(report);
  } catch (err) {
    next(err);
  }
});

reportsRouter.use(requireRole('ADMIN', 'MANAGER'));

reportsRouter.get('/overview', async (req, res, next) => {
  try {
    const fromCheck = parseDateQueryParam(req.query.from, 'from');
    const toCheck = parseDateQueryParam(req.query.to, 'to');
    if (!fromCheck.ok || !toCheck.ok) {
      res.status(400).json({ error: !fromCheck.ok ? fromCheck.error : (!toCheck.ok ? toCheck.error : 'Invalid date') });
      return;
    }
    const report = await buildSalesReport(fromCheck.value, toCheck.value, null);
    res.json(report);
  } catch (err) {
    next(err);
  }
});

reportsRouter.get('/stock-balance', async (req, res, next) => {
  try {
    const fromCheck = parseDateQueryParam(req.query.from, 'from');
    const toCheck = parseDateQueryParam(req.query.to, 'to');
    if (!fromCheck.ok || !toCheck.ok) {
      res.status(400).json({ error: !fromCheck.ok ? fromCheck.error : (!toCheck.ok ? toCheck.error : 'Invalid date') });
      return;
    }
    const report = await buildSalesReport(fromCheck.value, toCheck.value, null);
    res.json({ stockBalance: report.stockBalance });
  } catch (err) {
    next(err);
  }
});

reportsRouter.get('/export', async (req, res, next) => {
  try {
    const fromCheck = parseDateQueryParam(req.query.from, 'from');
    const toCheck = parseDateQueryParam(req.query.to, 'to');
    if (!fromCheck.ok || !toCheck.ok) {
      res.status(400).json({ error: !fromCheck.ok ? fromCheck.error : (!toCheck.ok ? toCheck.error : 'Invalid date') });
      return;
    }
    const from = fromCheck.value;
    const to = toCheck.value;
    const params: any[] = [];
    const conditions: string[] = [];
    if (from) {
      params.push(from);
      conditions.push(`s.sold_at >= $${params.length}::timestamptz`);
    }
    if (to) {
      params.push(to);
      conditions.push(`s.sold_at <= $${params.length}::timestamptz`);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rowsRes = await getDb().query(
      `SELECT s.receipt_number, s.sold_at, s.terminal_id, u.full_name AS cashier_name,
              s.status AS sale_status, s.subtotal, s.discount_amount, s.tax_amount, s.total_amount,
              COALESCE(
                (SELECT STRING_AGG(p.method, ' + ' ORDER BY p.created_at) FROM payments p WHERE p.sale_id = s.id),
                ''
              ) AS payment_method,
              COALESCE(
                (SELECT STRING_AGG(p.status, ' + ' ORDER BY p.created_at) FROM payments p WHERE p.sale_id = s.id),
                ''
              ) AS payment_status,
              COALESCE(
                (SELECT STRING_AGG(p.transaction_reference, ', ' ORDER BY p.created_at)
                 FROM payments p WHERE p.sale_id = s.id AND p.transaction_reference IS NOT NULL),
                ''
              ) AS transaction_reference,
              s.created_offline, s.sync_status
       FROM sales s
       JOIN users u ON u.id = s.cashier_id
       ${whereClause}
       ORDER BY s.sold_at DESC
       LIMIT 2000`,
      params
    );

    const headers = [
      'Receipt Number',
      'Date/Time',
      'Terminal',
      'Cashier',
      'Sale Status',
      'Subtotal (KSh)',
      'Discount (KSh)',
      'Tax (KSh)',
      'Total (KSh)',
      'Payment Method',
      'Payment Status',
      'Reference',
      'Offline',
      'Sync Status',
    ];

    const lines = [
      headers.join(','),
      ...rowsRes.rows.map((r) =>
        [
          r.receipt_number,
          new Date(r.sold_at).toISOString(),
          r.terminal_id,
          r.cashier_name,
          r.sale_status,
          r.subtotal,
          r.discount_amount,
          r.tax_amount,
          r.total_amount,
          r.payment_method,
          r.payment_status,
          r.transaction_reference,
          r.created_offline ? 'Yes' : 'No',
          r.sync_status,
        ]
          .map(escapeCsvCell)
          .join(',')
      ),
    ];

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="kilifi-pos-sales-report.csv"');
    res.send(lines.join('\n'));
  } catch (err) {
    next(err);
  }
});

reportsRouter.get('/audit-logs', async (_req, res, next) => {
  try {
    const result = await getDb().query(
      `SELECT a.*, u.username AS actor_username, u.full_name AS actor_name
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_id
       ORDER BY a.created_at DESC
       LIMIT 200`
    );
    res.json({ logs: result.rows });
  } catch (err) {
    next(err);
  }
});

reportsRouter.get('/inventory-analytics', async (_req, res, next) => {
  try {
    const db = getDb();
    const [
      stockOnHandRes,
      lowStockRes,
      consumptionRes,
      recipeCostChangesRes,
      profitabilityRes,
      wastageRes,
      adjustmentsRes,
      purchaseHistoryRes,
      shiftReconciliationRes,
    ] = await Promise.all([
      db.query(
        `SELECT i.id, i.sku, i.name, i.category, i.consumption_unit, i.current_stock::float,
                i.reorder_level::float, i.purchase_cost::float, i.conversion_factor::float,
                (i.current_stock * (i.purchase_cost / NULLIF(i.conversion_factor, 0)))::float AS stock_value,
                i.expiry_date, s.name AS supplier_name
         FROM ingredients i
         LEFT JOIN suppliers s ON s.id = i.supplier_id
         WHERE i.is_active = TRUE
         ORDER BY i.name ASC`
      ),
      db.query(
        `SELECT id, sku, name, category, consumption_unit, current_stock::float, reorder_level::float
         FROM ingredients
         WHERE is_active = TRUE AND current_stock <= reorder_level
         ORDER BY current_stock ASC`
      ),
      db.query(
        `SELECT i.id AS ingredient_id, i.sku, i.name AS ingredient_name, i.consumption_unit,
                ABS(COALESCE(SUM(m.quantity_delta), 0))::float AS total_consumed,
                ABS(COALESCE(SUM(m.quantity_delta * m.unit_cost_snapshot), 0))::float AS consumption_cost
         FROM ingredient_stock_movements m
         JOIN ingredients i ON i.id = m.ingredient_id
         WHERE m.movement_type = 'SALE_DEDUCTION'
         GROUP BY i.id, i.sku, i.name, i.consumption_unit
         ORDER BY total_consumed DESC`
      ),
      db.query(
        `SELECT r.name AS recipe_name, rv.version_number, rv.total_recipe_cost::float,
                rv.cost_per_serving::float, rv.created_at, u.full_name AS created_by_name
         FROM recipe_versions rv
         JOIN recipes r ON r.id = rv.recipe_id
         LEFT JOIN users u ON u.id = rv.created_by
         ORDER BY r.name ASC, rv.version_number DESC
         LIMIT 100`
      ),
      db.query(
        `SELECT p.id AS product_id, p.name AS product_name, c.name AS category_name,
                p.base_price::float AS selling_price,
                rv.cost_per_serving::float AS recipe_cost,
                COALESCE(SUM(si.quantity) FILTER (WHERE s.status = 'COMPLETED'), 0)::int AS units_sold,
                COALESCE(SUM(si.line_total) FILTER (WHERE s.status = 'COMPLETED'), 0)::float AS revenue,
                COALESCE(SUM(
                  CASE
                    WHEN s.status = 'COMPLETED' THEN
                      si.quantity * COALESCE(
                        si.recipe_cost_per_serving_snapshot,
                        rv.cost_per_serving,
                        CASE WHEN p.last_purchase_cost > 0 THEN p.last_purchase_cost / NULLIF(p.scoops_per_packet, 0) ELSE NULL END,
                        0
                      )
                    ELSE 0
                  END
                ), 0)::float AS total_cogs,
                COALESCE(SUM(si.quantity) FILTER (
                  WHERE s.status = 'COMPLETED'
                    AND si.recipe_cost_per_serving_snapshot IS NULL
                    AND rv.cost_per_serving IS NULL
                    AND NOT (p.last_purchase_cost > 0 AND p.scoops_per_packet > 0)
                ), 0)::int AS units_missing_cost
         FROM products p
         JOIN categories c ON c.id = p.category_id
         LEFT JOIN recipes r ON r.product_id = p.id AND r.is_active = TRUE
         LEFT JOIN recipe_versions rv ON rv.id = r.active_version_id
         LEFT JOIN sale_items si ON si.product_id = p.id
         LEFT JOIN sales s ON s.id = si.sale_id
         GROUP BY p.id, p.name, c.name, p.base_price, rv.cost_per_serving, p.last_purchase_cost, p.scoops_per_packet
         ORDER BY revenue DESC, p.name ASC`
      ),
      db.query(
        `SELECT m.id, m.movement_type, ABS(m.quantity_delta)::float AS quantity,
                ABS(m.quantity_delta * m.unit_cost_snapshot)::float AS cost_loss,
                m.reason, m.created_at, i.name AS ingredient_name, i.consumption_unit,
                u.full_name AS actor_name
         FROM ingredient_stock_movements m
         JOIN ingredients i ON i.id = m.ingredient_id
         LEFT JOIN users u ON u.id = m.actor_id
         WHERE m.movement_type LIKE 'WASTAGE_%'
         ORDER BY m.created_at DESC
         LIMIT 100`
      ),
      db.query(
        `SELECT m.id, m.movement_type, m.quantity_delta::float, m.balance_after::float,
                m.reason, m.created_at, i.name AS ingredient_name, i.consumption_unit,
                u.full_name AS actor_name
         FROM ingredient_stock_movements m
         JOIN ingredients i ON i.id = m.ingredient_id
         LEFT JOIN users u ON u.id = m.actor_id
         WHERE m.movement_type IN ('STOCK_COUNT_ADJUSTMENT', 'MANUAL_ADJUSTMENT')
         ORDER BY m.created_at DESC
         LIMIT 100`
      ),
      db.query(
        `SELECT po.po_number, po.status, po.total_estimated_cost::float, po.created_at,
                s.name AS supplier_name, u.full_name AS created_by_name
         FROM purchase_orders po
         JOIN suppliers s ON s.id = po.supplier_id
         LEFT JOIN users u ON u.id = po.created_by
         ORDER BY po.created_at DESC
         LIMIT 100`
      ),
      db.query(
        `SELECT sh.id, sh.terminal_id, sh.status, sh.opening_float::float,
                sh.expected_closing_cash::float, sh.actual_closing_cash::float,
                sh.cash_variance::float, sh.opened_at, sh.closed_at, sh.reconciled_at,
                u.full_name AS cashier_name, ru.full_name AS reconciled_by_name
         FROM shifts sh
         JOIN users u ON u.id = sh.cashier_id
         LEFT JOIN users ru ON ru.id = sh.reconciled_by
         ORDER BY sh.opened_at DESC
         LIMIT 100`
      ),
    ]);

    res.json({
      stockOnHand: stockOnHandRes.rows,
      lowStockAlerts: lowStockRes.rows,
      ingredientConsumption: consumptionRes.rows,
      recipeCostChanges: recipeCostChangesRes.rows,
      productProfitability: profitabilityRes.rows.map((r) => {
        const costComplete = Number(r.units_missing_cost || 0) === 0;
        return {
          ...r,
          has_recipe: r.recipe_cost !== null,
          cost_data_complete: costComplete,
          total_cogs: costComplete ? Number(Number(r.total_cogs || 0).toFixed(2)) : null,
          gross_profit: costComplete
            ? Number((Number(r.revenue || 0) - Number(r.total_cogs || 0)).toFixed(2))
            : null,
        };
      }),
      wastage: wastageRes.rows,
      stockAdjustments: adjustmentsRes.rows,
      purchaseHistory: purchaseHistoryRes.rows,
      shiftReconciliation: shiftReconciliationRes.rows,
    });
  } catch (err) {
    next(err);
  }
});
