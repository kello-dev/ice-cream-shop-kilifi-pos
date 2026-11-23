import { Router } from 'express';
import { getDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

export const reportsRouter = Router();

reportsRouter.use(requireAuth);
reportsRouter.use(requireRole('ADMIN', 'MANAGER'));

reportsRouter.get('/overview', async (req, res, next) => {
  try {
    const from = typeof req.query.from === 'string' && req.query.from ? req.query.from : null;
    const to = typeof req.query.to === 'string' && req.query.to ? req.query.to : null;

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

    const [
      summaryRes,
      dailyRes,
      weeklyRes,
      monthlyRes,
      productRevRes,
      flavourPerfRes,
      toppingsPerfRes,
      cashierPerfRes,
      paymentBreakdownRes,
    ] = await Promise.all([
      db.query(
        `SELECT
           COUNT(*) FILTER (WHERE s.status = 'COMPLETED')::int AS completed_orders,
           COALESCE(SUM(s.total_amount) FILTER (WHERE s.status = 'COMPLETED'), 0)::float AS gross_revenue,
           COALESCE(SUM(s.discount_amount) FILTER (WHERE s.status = 'COMPLETED'), 0)::float AS total_discounts,
           COUNT(*) FILTER (WHERE s.status = 'REFUNDED')::int AS refunded_orders,
           COALESCE(SUM(s.total_amount) FILTER (WHERE s.status = 'REFUNDED'), 0)::float AS refunded_amount,
           COUNT(*) FILTER (WHERE s.status = 'PENDING_PAYMENT')::int AS pending_orders,
           COALESCE(SUM(s.total_amount) FILTER (WHERE s.status = 'PENDING_PAYMENT'), 0)::float AS pending_amount
         FROM sales s
         WHERE 1=1 ${dateFilter}`,
        params
      ),
      db.query(
        `SELECT TO_CHAR(DATE_TRUNC('day', s.sold_at), 'YYYY-MM-DD') AS period,
                COUNT(*)::int AS orders,
                COALESCE(SUM(s.total_amount), 0)::float AS revenue
         FROM sales s
         WHERE s.status = 'COMPLETED' ${dateFilter}
         GROUP BY 1 ORDER BY 1 DESC LIMIT 30`,
        params
      ),
      db.query(
        `SELECT TO_CHAR(DATE_TRUNC('week', s.sold_at), 'IYYY-"W"IW') AS period,
                COUNT(*)::int AS orders,
                COALESCE(SUM(s.total_amount), 0)::float AS revenue
         FROM sales s
         WHERE s.status = 'COMPLETED' ${dateFilter}
         GROUP BY 1 ORDER BY 1 DESC LIMIT 12`,
        params
      ),
      db.query(
        `SELECT TO_CHAR(DATE_TRUNC('month', s.sold_at), 'YYYY-MM') AS period,
                COUNT(*)::int AS orders,
                COALESCE(SUM(s.total_amount), 0)::float AS revenue
         FROM sales s
         WHERE s.status = 'COMPLETED' ${dateFilter}
         GROUP BY 1 ORDER BY 1 DESC LIMIT 12`,
        params
      ),
      db.query(
        `SELECT si.product_name_snapshot AS product_name,
                si.category_name_snapshot AS category_name,
                SUM(si.quantity)::int AS quantity_sold,
                COALESCE(SUM(si.line_total), 0)::float AS revenue
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id
         WHERE s.status = 'COMPLETED' ${dateFilter}
         GROUP BY si.product_name_snapshot, si.category_name_snapshot
         ORDER BY revenue DESC`,
        params
      ),
      db.query(
        `SELECT f.id AS flavour_id,
                f.name AS flavour_name,
                COALESCE(SUM(si.quantity) FILTER (WHERE s.status = 'COMPLETED'), 0)::int AS quantity_sold,
                COALESCE(SUM(si.line_total) FILTER (WHERE s.status = 'COMPLETED'), 0)::float AS revenue
         FROM flavours f
         LEFT JOIN sale_items si ON si.flavour_id = f.id
         LEFT JOIN sales s ON s.id = si.sale_id ${dateFilter}
         GROUP BY f.id, f.name
         ORDER BY quantity_sold DESC, revenue DESC, f.name ASC`,
        params
      ),
      db.query(
        `SELECT CASE WHEN si.has_toppings THEN 'With Toppings' ELSE 'Plain' END AS variant,
                SUM(si.quantity)::int AS quantity_sold,
                COALESCE(SUM(si.line_total), 0)::float AS revenue
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id
         WHERE s.status = 'COMPLETED' ${dateFilter}
         GROUP BY 1
         ORDER BY revenue DESC`,
        params
      ),
      db.query(
        `SELECT u.id AS cashier_id,
                u.full_name AS cashier_name,
                u.username,
                COUNT(s.id)::int AS orders,
                COALESCE(SUM(s.total_amount), 0)::float AS revenue
         FROM users u
         LEFT JOIN sales s ON s.cashier_id = u.id AND s.status = 'COMPLETED' ${dateFilter}
         WHERE u.is_active = TRUE
         GROUP BY u.id, u.full_name, u.username
         ORDER BY revenue DESC`,
        params
      ),
      db.query(
        `SELECT p.method,
                p.status,
                COUNT(*)::int AS count,
                COALESCE(SUM(p.amount), 0)::float AS total_amount
         FROM payments p
         JOIN sales s ON s.id = p.sale_id
         WHERE 1=1 ${dateFilter}
         GROUP BY p.method, p.status
         ORDER BY p.method, p.status`,
        params
      ),
    ]);

    const allFlavours = flavourPerfRes.rows;
    const bestSellingFlavours = [...allFlavours]
      .sort((a, b) => b.quantity_sold - a.quantity_sold || b.revenue - a.revenue)
      .slice(0, 5);
    const leastSellingFlavours = [...allFlavours]
      .sort((a, b) => a.quantity_sold - b.quantity_sold || a.revenue - b.revenue)
      .slice(0, 5);

    res.json({
      summary: summaryRes.rows[0],
      dailySales: dailyRes.rows,
      weeklySales: weeklyRes.rows,
      monthlySales: monthlyRes.rows,
      revenuePerProduct: productRevRes.rows,
      flavourPerformance: allFlavours,
      bestSellingFlavours,
      leastSellingFlavours,
      plainVsToppings: toppingsPerfRes.rows,
      salesPerCashier: cashierPerfRes.rows,
      paymentBreakdown: paymentBreakdownRes.rows,
    });
  } catch (err) {
    next(err);
  }
});

reportsRouter.get('/export', async (req, res, next) => {
  try {
    const rowsRes = await getDb().query(
      `SELECT s.receipt_number, s.sold_at, s.terminal_id, u.full_name AS cashier_name,
              s.status AS sale_status, s.subtotal, s.discount_amount, s.tax_amount, s.total_amount,
              p.method AS payment_method, p.status AS payment_status, p.transaction_reference,
              s.created_offline, s.sync_status
       FROM sales s
       JOIN users u ON u.id = s.cashier_id
       LEFT JOIN payments p ON p.sale_id = s.id
       ORDER BY s.sold_at DESC
       LIMIT 2000`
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

    const escapeCsv = (val: unknown) => {
      const str = val === null || val === undefined ? '' : String(val);
      return `"${str.replace(/"/g, '""')}"`;
    };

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
          .map(escapeCsv)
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
                COALESCE(SUM(si.quantity * COALESCE(si.recipe_cost_per_serving_snapshot, rv.cost_per_serving, 0)) FILTER (WHERE s.status = 'COMPLETED'), 0)::float AS total_cogs
         FROM products p
         JOIN categories c ON c.id = p.category_id
         LEFT JOIN recipes r ON r.product_id = p.id AND r.is_active = TRUE
         LEFT JOIN recipe_versions rv ON rv.id = r.active_version_id
         LEFT JOIN sale_items si ON si.product_id = p.id
         LEFT JOIN sales s ON s.id = si.sale_id
         GROUP BY p.id, p.name, c.name, p.base_price, rv.cost_per_serving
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
      productProfitability: profitabilityRes.rows.map((r) => ({
        ...r,
        has_recipe: r.recipe_cost !== null,
        gross_profit: Number((r.revenue - r.total_cogs).toFixed(2)),
      })),
      wastage: wastageRes.rows,
      stockAdjustments: adjustmentsRes.rows,
      purchaseHistory: purchaseHistoryRes.rows,
      shiftReconciliation: shiftReconciliationRes.rows,
    });
  } catch (err) {
    next(err);
  }
});
