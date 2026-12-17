export interface OfflineReportSaleLike {
  paymentMethod?: string;
  totalAmount: number;
  soldAt?: string;
}

export interface OfflineReportExpLike {
  clientExpenseId: string;
  category: string;
  totalCost: number;
  submittedAt: string;
}

export function matchesReportDateRange(
  isoDate: string | undefined | null,
  from?: string,
  to?: string
): boolean {
  if (!isoDate) return true;
  const t = new Date(isoDate).getTime();
  if (Number.isNaN(t)) return true;
  if (from && t < new Date(`${from}T00:00:00`).getTime()) return false;
  if (to && t > new Date(`${to}T23:59:59.999`).getTime()) return false;
  return true;
}

export function buildOfflineReportData(input: {
  cachedReport: any | null;
  cachedExpenditures?: any[] | null;
  pendingSales: OfflineReportSaleLike[];
  pendingExpenditures: OfflineReportExpLike[];
  isSupervisor: boolean;
  from?: string;
  to?: string;
}): any {
  const {
    cachedReport,
    cachedExpenditures = [],
    pendingSales,
    pendingExpenditures,
    isSupervisor,
    from,
    to,
  } = input;

  const filteredPendingSales = pendingSales.filter((s) =>
    matchesReportDateRange(s.soldAt, from, to)
  );
  const pendingCashTotal = filteredPendingSales
    .filter((s) => s.paymentMethod === 'CASH')
    .reduce((sum, s) => sum + Number(s.totalAmount || 0), 0);

  const syncedClientIds = new Set(
    (cachedExpenditures || [])
      .map((e: any) => e?.client_expense_id)
      .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
  );

  const filteredPendingExps = isSupervisor
    ? pendingExpenditures.filter(
        (e) =>
          !syncedClientIds.has(e.clientExpenseId) &&
          matchesReportDateRange(e.submittedAt, from, to)
      )
    : [];

  const pendingExpTotal = Number(
    filteredPendingExps.reduce((sum, e) => sum + Number(e.totalCost || 0), 0).toFixed(2)
  );

  const base = cachedReport || {};
  const baseSummary = base.summary || {};

  const actualCashCollected = Number(
    (Number(baseSummary.actual_cash_collected || 0) + pendingCashTotal).toFixed(2)
  );
  const actualMpesaCollected = Number(baseSummary.actual_mpesa_collected || 0);
  const otherCollections = Number(baseSummary.other_collections || 0);
  const actualMoneyCollected = Number(
    (actualCashCollected + actualMpesaCollected + otherCollections).toFixed(2)
  );

  const approvedExpTotal = isSupervisor
    ? Number(baseSummary.approved_expenditure_total || 0)
    : 0;
  const combinedPendingExpTotal = isSupervisor
    ? Number((Number(baseSummary.pending_expenditure_total || 0) + pendingExpTotal).toFixed(2))
    : 0;
  const rejectedExpTotal = isSupervisor
    ? Number(baseSummary.rejected_expenditure_total || 0)
    : 0;

  const netCashAfterExpenditures = isSupervisor
    ? Number((actualMoneyCollected - approvedExpTotal).toFixed(2))
    : null;

  // Merge offline pending expenditures into category & daily breakdowns
  const catMap = new Map<
    string,
    {
      category: string;
      approved_total: number;
      approved_count: number;
      pending_total: number;
      pending_count: number;
    }
  >();
  for (const row of base.expendituresByCategory || []) {
    catMap.set(row.category, {
      category: row.category,
      approved_total: Number(row.approved_total || 0),
      approved_count: Number(row.approved_count || 0),
      pending_total: Number(row.pending_total || 0),
      pending_count: Number(row.pending_count || 0),
    });
  }
  const dayMap = new Map<
    string,
    {
      period: string;
      approved_total: number;
      approved_count: number;
      pending_total: number;
      pending_count: number;
    }
  >();
  for (const row of base.dailyExpenditures || []) {
    dayMap.set(row.period, {
      period: row.period,
      approved_total: Number(row.approved_total || 0),
      approved_count: Number(row.approved_count || 0),
      pending_total: Number(row.pending_total || 0),
      pending_count: Number(row.pending_count || 0),
    });
  }

  for (const exp of filteredPendingExps) {
    const cat = exp.category || 'Other Operating Expense';
    const existingCat = catMap.get(cat) || {
      category: cat,
      approved_total: 0,
      approved_count: 0,
      pending_total: 0,
      pending_count: 0,
    };
    existingCat.pending_total = Number((existingCat.pending_total + Number(exp.totalCost || 0)).toFixed(2));
    existingCat.pending_count += 1;
    catMap.set(cat, existingCat);

    const period = (exp.submittedAt || '').slice(0, 10);
    if (period) {
      const existingDay = dayMap.get(period) || {
        period,
        approved_total: 0,
        approved_count: 0,
        pending_total: 0,
        pending_count: 0,
      };
      existingDay.pending_total = Number((existingDay.pending_total + Number(exp.totalCost || 0)).toFixed(2));
      existingDay.pending_count += 1;
      dayMap.set(period, existingDay);
    }
  }

  return {
    ...base,
    summary: {
      completed_orders: Number(baseSummary.completed_orders || 0) + filteredPendingSales.length,
      net_sales: Number((Number(baseSummary.net_sales || 0) + pendingCashTotal).toFixed(2)),
      normal_sales_value: Number(
        (Number(baseSummary.normal_sales_value || 0) + pendingCashTotal).toFixed(2)
      ),
      total_discounts: Number(baseSummary.total_discounts || 0),
      average_transaction_value: Number(baseSummary.average_transaction_value || 0),
      actual_cash_collected: actualCashCollected,
      actual_mpesa_collected: actualMpesaCollected,
      other_collections: otherCollections,
      actual_money_collected: actualMoneyCollected,
      in_house_consumption_value: Number(baseSummary.in_house_consumption_value || 0),
      in_house_amount_paid: Number(baseSummary.in_house_amount_paid || 0),
      in_house_outstanding_value: Number(baseSummary.in_house_outstanding_value || 0),
      unconfirmed_mpesa_amount: Number(baseSummary.unconfirmed_mpesa_amount || 0),
      unconfirmed_mpesa_count: Number(baseSummary.unconfirmed_mpesa_count || 0),
      refunded_amount: Number(baseSummary.refunded_amount || 0),
      pending_amount: Number(baseSummary.pending_amount || 0),
      pending_orders: Number(baseSummary.pending_orders || 0),
      approved_expenditure_total: approvedExpTotal,
      pending_expenditure_total: combinedPendingExpTotal,
      rejected_expenditure_total: rejectedExpTotal,
      net_cash_after_expenditures: netCashAfterExpenditures,
      stock_purchase_vat: Number(baseSummary.stock_purchase_vat || 0),
    },
    expendituresByCategory: Array.from(catMap.values()),
    dailyExpenditures: Array.from(dayMap.values()).sort((a, b) =>
      b.period.localeCompare(a.period)
    ),
    bestSellingFlavours: base.bestSellingFlavours || [],
    leastSellingFlavours: base.leastSellingFlavours || [],
    plainVsToppings: base.plainVsToppings || [],
    salesPerCashier: base.salesPerCashier || [],
    paymentBreakdown: base.paymentBreakdown || [],
    stockRecommendations: base.stockRecommendations || [],
    offlinePendingSalesCount: filteredPendingSales.length,
    offlinePendingExpCount: filteredPendingExps.length,
    offlinePendingExpTotal: pendingExpTotal,
    hasCachedBase: Boolean(cachedReport),
  };
}
