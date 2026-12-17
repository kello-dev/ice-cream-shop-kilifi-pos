import { useEffect, useState } from 'react';
import { AlertCircle, Download, Printer, TrendingUp } from 'lucide-react';
import { apiRequest, getAuthToken } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import {
  getPendingOfflinePurchases,
  getPendingOfflineSales,
  loadDataCache,
  saveDataCache,
} from '../db/indexedDb';
import {
  exportExpendituresWorkbook,
  exportInHouseWorkbook,
  exportSalesReportWorkbook,
  exportStockReportWorkbook,
} from '../utils/excelExport';
import { prepareStockReportExportData } from '../utils/stockReportSync';
import { buildOfflineReportData, matchesReportDateRange } from '../utils/offlineReports';

export function ReportsPage() {
  const { user } = useAuth();
  const { isOnline, pendingSales, pendingPurchases, pendingExpenditures, lastSyncedAt, syncNow } = useSync();
  const isSupervisor = user?.role === 'ADMIN' || user?.role === 'MANAGER';

  const [tab, setTab] = useState<'SALES' | 'INVENTORY'>('SALES');
  const [data, setData] = useState<any | null>(null);
  const [invData, setInvData] = useState<any | null>(null);
  const [from, setFrom] = useState(() => new Date().toISOString().slice(0, 10));
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [appliedFrom, setAppliedFrom] = useState(() => new Date().toISOString().slice(0, 10));
  const [appliedTo, setAppliedTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [isOfflineReport, setIsOfflineReport] = useState(false);
  const [reportCachedAt, setReportCachedAt] = useState<string | null>(null);

  const loadReports = async (customFrom = from, customTo = to) => {
    setAppliedFrom(customFrom);
    setAppliedTo(customTo);
    setLoading(true);
    setError('');
    try {
      if (navigator.onLine) {
        const qs = new URLSearchParams();
        if (customFrom) qs.set('from', new Date(`${customFrom}T00:00:00`).toISOString());
        if (customTo) qs.set('to', new Date(`${customTo}T23:59:59.999`).toISOString());

        const salesEndpoint = isSupervisor
          ? `/reports/overview?${qs.toString()}`
          : `/reports/cashier?${qs.toString()}`;

        const [salesRes, invRes] = await Promise.all([
          apiRequest(salesEndpoint),
          isSupervisor ? apiRequest('/reports/inventory-analytics') : Promise.resolve(null),
        ]);
        setData(salesRes);
        setInvData(invRes);
        setIsOfflineReport(false);
        setReportCachedAt(new Date().toISOString());
        void saveDataCache(`reports_${isSupervisor ? 'sup' : 'cash'}`, {
          data: salesRes,
          invData: invRes,
        }).catch(() => {});
        return;
      }
    } catch {
      // Fall back to local cache + pending offline records
    } finally {
      setLoading(false);
    }

    const [cached, cachedExps] = await Promise.all([
      loadDataCache<{ data: any; invData: any }>(`reports_${isSupervisor ? 'sup' : 'cash'}`),
      isSupervisor ? loadDataCache<any[]>('expenditures') : Promise.resolve(null),
    ]);
    const offlineReport = buildOfflineReportData({
      cachedReport: cached?.data?.data || null,
      cachedExpenditures: cachedExps?.data || null,
      pendingSales,
      pendingExpenditures,
      isSupervisor,
      from: customFrom,
      to: customTo,
    });
    setData(offlineReport);
    setInvData(cached?.data?.invData || null);
    setIsOfflineReport(true);
    setReportCachedAt(cached?.updatedAt || lastSyncedAt);
  };

  useEffect(() => {
    loadReports();
  }, []);

  const applyPreset = (preset: 'TODAY' | 'YESTERDAY' | 'WEEK' | 'ALL') => {
    const today = new Date();
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    if (preset === 'TODAY') {
      const f = fmt(today);
      setFrom(f);
      setTo(f);
      loadReports(f, f);
    } else if (preset === 'YESTERDAY') {
      const y = new Date(today);
      y.setDate(today.getDate() - 1);
      const f = fmt(y);
      setFrom(f);
      setTo(f);
      loadReports(f, f);
    } else if (preset === 'WEEK') {
      const w = new Date(today);
      w.setDate(today.getDate() - 6);
      const f = fmt(w);
      const t = fmt(today);
      setFrom(f);
      setTo(t);
      loadReports(f, t);
    } else {
      setFrom('');
      setTo('');
      loadReports('', '');
    }
  };

  const handleExportCsv = async () => {
    const token = getAuthToken();
    const res = await fetch('/api/reports/export', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kilifi-pos-sales-report.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const matchesDateRange = (isoDate: string | undefined | null) =>
    matchesReportDateRange(isoDate, appliedFrom, appliedTo);

  const handleExportSalesExcel = async () => {
    let salesRows: any[] = [];
    if (navigator.onLine) {
      try {
        const params = new URLSearchParams({ limit: '500' });
        if (appliedFrom) params.set('from', new Date(`${appliedFrom}T00:00:00`).toISOString());
        if (appliedTo) params.set('to', new Date(`${appliedTo}T23:59:59.999`).toISOString());
        const res = await apiRequest<{ sales: any[] }>(`/sales?${params.toString()}`);
        salesRows = res.sales || [];
      } catch {
        // fallback below
      }
    }
    if (salesRows.length === 0) {
      const cached = await loadDataCache<any[]>('sales');
      salesRows = (cached?.data || []).filter((s) => matchesDateRange(s.sold_at || s.created_at));
    }
    const merged = [
      ...pendingSales
        .filter((s) => matchesDateRange(s.soldAt))
        .map((s) => ({
          receipt_number: s.receiptNumber,
          sold_at: s.soldAt,
          terminal_id: s.terminalId,
          cashier_name: s.cashierName,
          subtotal: s.subtotal,
          discount_amount: s.discountAmount,
          tax_amount: s.taxAmount,
          total_amount: s.totalAmount,
          status: s.paymentMethod === 'MPESA' ? 'PENDING_PAYMENT' : 'COMPLETED',
          payment_method: s.paymentMethod,
          sync_status: 'PENDING SYNC',
        })),
      ...salesRows,
    ];
    await exportSalesReportWorkbook(merged, {
      dateRangeLabel: appliedFrom || appliedTo ? `${appliedFrom || 'Start'} to ${appliedTo || 'Today'}` : 'All Dates',
      isOffline: !isOnline || isOfflineReport,
      lastSyncedAt: reportCachedAt || lastSyncedAt,
    });
  };

  const handleExportExpExcel = async () => {
    let expRows: any[] = [];
    if (navigator.onLine) {
      try {
        const params = new URLSearchParams();
        if (appliedFrom) params.set('from', new Date(`${appliedFrom}T00:00:00`).toISOString());
        if (appliedTo) params.set('to', new Date(`${appliedTo}T23:59:59.999`).toISOString());
        const qs = params.toString();
        const res = await apiRequest<{ expenditures: any[] }>(`/expenditures${qs ? `?${qs}` : ''}`);
        expRows = res.expenditures || [];
      } catch {
        // fallback below
      }
    }
    if (expRows.length === 0) {
      const cached = await loadDataCache<any[]>('expenditures');
      expRows = (cached?.data || []).filter((e) => matchesDateRange(e.submitted_at));
    }
    const merged = [
      ...pendingExpenditures
        .filter((e) => matchesDateRange(e.submittedAt))
        .map((e) => ({
          submitted_at: e.submittedAt,
          category: e.category,
          description: e.description,
          quantity: e.quantity,
          unit_of_measure: e.unitOfMeasure,
          unit_cost: e.unitCost,
          total_cost: e.totalCost,
          purchased_by_name: e.purchasedByName,
          receipt_reference: e.receiptReference,
          is_offline_pending: true,
        })),
      ...expRows,
    ];
    await exportExpendituresWorkbook(merged, {
      dateRangeLabel: appliedFrom || appliedTo ? `${appliedFrom || 'Start'} to ${appliedTo || 'Today'}` : 'All Dates',
      isOffline: !isOnline || isOfflineReport,
      lastSyncedAt: reportCachedAt || lastSyncedAt,
    });
  };

  const handleExportInHouseExcel = async () => {
    let inHouseRows: any[] = [];
    if (navigator.onLine) {
      try {
        const res = await apiRequest<{ records: any[] }>('/payments/in-house');
        inHouseRows = (res.records || []).filter((r) => matchesDateRange(r.sold_at || r.created_at));
      } catch {
        // fallback below
      }
    }
    if (inHouseRows.length === 0) {
      const cached = await loadDataCache<any[]>('in_house');
      inHouseRows = (cached?.data || []).filter((r) => matchesDateRange(r.sold_at || r.created_at));
    }
    await exportInHouseWorkbook(inHouseRows, {
      isOffline: !isOnline || isOfflineReport,
      lastSyncedAt: reportCachedAt || lastSyncedAt,
    });
  };

  const handleExportStockExcel = async () => {
    const prepared = await prepareStockReportExportData({
      isOnline: navigator.onLine && isOnline,
      appliedFrom,
      appliedTo,
      cachedStockRows: data?.stockBalance || [],
      syncPending: syncNow,
      fetchLiveOverview: (qs) =>
        apiRequest(isSupervisor ? `/reports/overview?${qs}` : `/reports/cashier?${qs}`),
      getPendingSales: getPendingOfflineSales,
      getPendingPurchases: getPendingOfflinePurchases,
      lastSyncedAt: reportCachedAt || lastSyncedAt,
    });

    if (prepared.refreshedOverview) {
      setData(prepared.refreshedOverview);
      setIsOfflineReport(false);
      setReportCachedAt(prepared.lastSyncedAt);
      void saveDataCache(`reports_${isSupervisor ? 'sup' : 'cash'}`, {
        data: prepared.refreshedOverview,
        invData,
      }).catch(() => {});
    }

    await exportStockReportWorkbook(prepared.rows, {
      dateRangeLabel: prepared.dateRangeLabel,
      isOffline: prepared.isOffline,
      lastSyncedAt: prepared.lastSyncedAt,
      pendingCount: prepared.totalPendingApplied,
    });
  };

  const totalPaymentValue =
    data?.paymentBreakdown?.reduce((s: number, p: any) => s + Number(p.total_amount || 0), 0) || 0;

  return (
    <div className="space-y-6">
      <div className="no-print flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            {isSupervisor ? 'Business Analytics & Reports' : 'Cashier Daily Performance Report'}
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            Ice Cream Shop Kilifi – Revenue, Collections, In-House Consumption, Flavours & Stock Recommendations
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => applyPreset('TODAY')}
            className="rounded-xl border border-kilifi-cream-border bg-white px-2.5 py-1.5 text-xs font-semibold hover:bg-kilifi-pink-light"
          >
            Today
          </button>
          <button
            onClick={() => applyPreset('YESTERDAY')}
            className="rounded-xl border border-kilifi-cream-border bg-white px-2.5 py-1.5 text-xs font-semibold hover:bg-kilifi-pink-light"
          >
            Yesterday
          </button>
          <button
            onClick={() => applyPreset('WEEK')}
            className="rounded-xl border border-kilifi-cream-border bg-white px-2.5 py-1.5 text-xs font-semibold hover:bg-kilifi-pink-light"
          >
            Last 7 Days
          </button>
          <button
            onClick={() => applyPreset('ALL')}
            className="rounded-xl border border-kilifi-cream-border bg-white px-2.5 py-1.5 text-xs font-semibold hover:bg-kilifi-pink-light"
          >
            All Time
          </button>
          <input
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="rounded-xl border border-kilifi-cream-border bg-white px-2.5 py-1.5 text-xs"
          />
          <input
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            className="rounded-xl border border-kilifi-cream-border bg-white px-2.5 py-1.5 text-xs"
          />
          <button
            onClick={() => loadReports()}
            className="rounded-xl bg-kilifi-pink px-3 py-1.5 text-xs font-semibold text-white hover:bg-kilifi-pink-dark"
          >
            Apply
          </button>
          {isSupervisor && (
            <button
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-cream-border bg-white px-3 py-1.5 text-xs font-semibold hover:bg-kilifi-cream-warm"
            >
              <Download className="h-3.5 w-3.5" /> CSV
            </button>
          )}
          <button
            onClick={handleExportSalesExcel}
            className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
          >
            <Download className="h-3.5 w-3.5" /> Sales Excel
          </button>
          {isSupervisor && (
            <>
              <button
                onClick={handleExportExpExcel}
                className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
              >
                <Download className="h-3.5 w-3.5" /> Expenses Excel
              </button>
              <button
                onClick={handleExportInHouseExcel}
                className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
              >
                <Download className="h-3.5 w-3.5" /> In-House Excel
              </button>
              <button
                onClick={handleExportStockExcel}
                className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
              >
                <Download className="h-3.5 w-3.5" /> Stock Excel
              </button>
            </>
          )}
          <button
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-cream-border bg-white px-3 py-1.5 text-xs font-semibold hover:bg-kilifi-cream-warm"
          >
            <Printer className="h-3.5 w-3.5" /> Print
          </button>
        </div>
      </div>

      {(!isOnline || isOfflineReport) && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <strong>OFFLINE DATA:</strong>{' '}
          {data?.hasCachedBase === false
            ? 'No cached server report is available yet; showing pending offline records only (synchronization pending).'
            : `Showing locally cached report metrics + ${pendingSales.length} pending offline sale(s)`}
          {pendingPurchases.length > 0 ? `, ${pendingPurchases.length} pending offline purchase(s)` : ''}
          {isSupervisor && pendingExpenditures.length > 0
            ? `, ${pendingExpenditures.length} pending offline expenditure(s) (KSh ${(data?.offlinePendingExpTotal ?? 0).toLocaleString()}, unapproved)`
            : ''}
          .
          {reportCachedAt ? ` Last synced: ${new Date(reportCachedAt).toLocaleString()}` : ''}
        </div>
      )}

      {(data?.stockBalance || []).some((r: any) => r.reconstruction_status === 'INCOMPLETE_HISTORY') && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-900 space-y-2">
          <div className="flex items-center gap-2 font-bold">
            <AlertCircle className="h-4 w-4 text-red-700 shrink-0" />
            <span>
              INCOMPLETE HISTORICAL LEDGER ({(data.stockBalance as any[]).filter((r) => r.reconstruction_status === 'INCOMPLETE_HISTORY').length} product(s)):
            </span>
          </div>
          <p>
            Pre-ledger movements are missing for the products below. Historical opening balances cannot be fully verified and are flagged as{' '}
            <code>INCOMPLETE_HISTORY</code> in both this view and the Stock Excel export.
          </p>
          <div className="overflow-x-auto rounded-lg border border-red-200 bg-white">
            <table className="w-full text-left text-[11px]">
              <thead className="bg-red-100/60 text-red-900">
                <tr>
                  <th className="px-2.5 py-1.5">Product</th>
                  <th className="px-2.5 py-1.5">Reconstruction Status</th>
                  <th className="px-2.5 py-1.5 text-right">Closing Stock</th>
                  <th className="px-2.5 py-1.5">Note</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-red-100">
                {(data.stockBalance as any[])
                  .filter((r) => r.reconstruction_status === 'INCOMPLETE_HISTORY')
                  .map((r) => (
                    <tr key={r.product_id}>
                      <td className="px-2.5 py-1.5 font-semibold">{r.product_name}</td>
                      <td className="px-2.5 py-1.5 font-mono text-red-700">{r.reconstruction_status}</td>
                      <td className="px-2.5 py-1.5 text-right font-semibold">{r.closing_stock}</td>
                      <td className="px-2.5 py-1.5 text-red-800">{r.reconstruction_note || 'Missing pre-ledger movement history'}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl bg-red-50 border border-red-200 p-4 text-sm text-red-700">
          {error}
        </div>
      )}

      {isSupervisor && (
        <div className="no-print flex gap-2 border-b border-kilifi-cream-border pb-2">
          <button
            onClick={() => setTab('SALES')}
            className={`rounded-xl px-4 py-1.5 text-xs font-semibold ${
              tab === 'SALES' ? 'bg-kilifi-pink text-white' : 'bg-white border border-kilifi-cream-border'
            }`}
          >
            Sales, Flavours & Stock Recommendations
          </button>
          <button
            onClick={() => setTab('INVENTORY')}
            className={`rounded-xl px-4 py-1.5 text-xs font-semibold ${
              tab === 'INVENTORY' ? 'bg-kilifi-pink text-white' : 'bg-white border border-kilifi-cream-border'
            }`}
          >
            Shift Reconciliation & Audit
          </button>
        </div>
      )}

      {loading || !data ? (
        <div className="py-12 text-center text-sm text-kilifi-chocolate-soft">
          Loading business analytics...
        </div>
      ) : tab === 'INVENTORY' && invData ? (
        <div className="space-y-4">
          <div className="rounded-2xl border bg-white p-4 shadow-sm">
            <h3 className="font-bold text-sm mb-2">Cashier Shift Reconciliation</h3>
            <div className="space-y-1.5 text-xs">
              {invData.shiftReconciliation.map((sh: any) => (
                <div key={sh.id} className="flex justify-between border-b py-1.5">
                  <span>
                    {sh.cashier_name} ({sh.status})
                  </span>
                  <strong>
                    Variance: {sh.cash_variance !== null ? `KSh ${sh.cash_variance}` : 'Open'}
                  </strong>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <>
          {/* Summary KPIs (Clearly separating actual money collected vs unpaid in-house) */}
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <div className="text-xs font-semibold text-kilifi-chocolate-soft">Normal Sales</div>
              <div className="mt-1 text-xl font-bold text-kilifi-chocolate">
                KSh {(data.summary.normal_sales_value ?? data.summary.net_sales).toLocaleString()}
              </div>
              <div className="text-[11px] text-kilifi-chocolate-soft mt-1">
                Total Net: KSh {data.summary.net_sales.toLocaleString()} • Disc: KSh{' '}
                {data.summary.total_discounts.toLocaleString()}
              </div>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/50 p-4 shadow-sm">
              <div className="text-xs font-semibold text-emerald-800">Actual Money Collected</div>
              <div className="mt-1 text-xl font-bold text-emerald-700">
                KSh {data.summary.actual_money_collected.toLocaleString()}
              </div>
              <div className="text-[11px] text-emerald-800 mt-1">
                Cash: {data.summary.actual_cash_collected.toLocaleString()} • M-Pesa:{' '}
                {data.summary.actual_mpesa_collected.toLocaleString()}
              </div>
            </div>

            <div className="rounded-2xl border border-amber-200 bg-amber-50/60 p-4 shadow-sm">
              <div className="text-xs font-semibold text-amber-900">In-House Consumption</div>
              <div className="mt-1 text-xl font-bold text-amber-800">
                KSh {data.summary.in_house_consumption_value.toLocaleString()}
              </div>
              <div className="text-[11px] text-amber-800 mt-1">
                Paid: KSh {(data.summary.in_house_amount_paid ?? 0).toLocaleString()} • Outstanding: KSh{' '}
                {data.summary.in_house_outstanding_value.toLocaleString()}
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <div className="text-xs font-semibold text-kilifi-chocolate-soft">Transactions</div>
              <div className="mt-1 text-xl font-bold text-kilifi-pink">
                {data.summary.completed_orders}
              </div>
              <div className="text-[11px] text-kilifi-chocolate-soft mt-1">
                Avg: KSh {data.summary.average_transaction_value.toLocaleString()} • Unconfirmed M-Pesa:{' '}
                {data.summary.unconfirmed_mpesa_count ?? 0} (KSh{' '}
                {(data.summary.unconfirmed_mpesa_amount ?? 0).toLocaleString()})
              </div>
            </div>

            {isSupervisor && (
              <>
                <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
                  <div className="text-xs font-semibold text-kilifi-chocolate-soft">
                    Approved Expenditures
                  </div>
                  <div className="mt-1 text-xl font-bold text-kilifi-chocolate">
                    KSh {(data.summary.approved_expenditure_total ?? 0).toLocaleString()}
                  </div>
                  <div className="text-[11px] text-kilifi-chocolate-soft mt-1">
                    Pending Exp: KSh {(data.summary.pending_expenditure_total ?? 0).toLocaleString()} • Stock VAT: KSh{' '}
                    {(data.summary.stock_purchase_vat ?? 0).toLocaleString()}
                  </div>
                </div>

                <div className="rounded-2xl border border-sky-200 bg-sky-50/50 p-4 shadow-sm">
                  <div className="text-xs font-semibold text-sky-900">
                    Net Cash After Approved Expenditures
                  </div>
                  <div className="mt-1 text-xl font-bold text-sky-800">
                    KSh{' '}
                    {(
                      data.summary.net_cash_after_expenditures ??
                      data.summary.actual_money_collected - (data.summary.approved_expenditure_total ?? 0)
                    ).toLocaleString()}
                  </div>
                  <div className="text-[11px] text-sky-800 mt-1">
                    Collected sales minus approved expenses (not accounting net profit)
                  </div>
                </div>
              </>
            )}

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <div className="text-xs font-semibold text-kilifi-chocolate-soft">Pending / Refunds</div>
              <div className="mt-1 text-xl font-bold text-red-700">
                KSh {data.summary.refunded_amount.toLocaleString()}
              </div>
              <div className="text-[11px] text-kilifi-chocolate-soft mt-1">
                Pending: KSh {data.summary.pending_amount.toLocaleString()} ({data.summary.pending_orders})
              </div>
            </div>
          </div>

          {/* Compact Expenditure Summary (Supervisors Only) */}
          {isSupervisor && (
            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-5 shadow-sm space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-bold text-base text-kilifi-chocolate">
                  Expenditure Summary (Selected Period)
                </h3>
                <div className="text-xs text-kilifi-chocolate-soft">
                  Approved: <strong className="text-emerald-700">KSh {(data.summary.approved_expenditure_total ?? 0).toLocaleString()}</strong>
                  {' • '}
                  Pending Approval: <strong className="text-amber-700">KSh {(data.summary.pending_expenditure_total ?? 0).toLocaleString()}</strong>
                  {(data.summary.rejected_expenditure_total ?? 0) > 0 && (
                    <>
                      {' • '}
                      Rejected: <strong className="text-red-700">KSh {Number(data.summary.rejected_expenditure_total).toLocaleString()}</strong>
                    </>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div>
                  <h4 className="font-semibold text-xs text-kilifi-chocolate-soft mb-2">
                    By Category (Approved vs Pending)
                  </h4>
                  {(data.expendituresByCategory || []).length === 0 ? (
                    <p className="text-xs text-kilifi-chocolate-soft">No expenditures in this period.</p>
                  ) : (
                    <div className="space-y-1.5 text-xs">
                      {(data.expendituresByCategory || []).map((c: any) => (
                        <div key={c.category} className="flex justify-between border-b border-kilifi-cream-border/60 pb-1">
                          <span className="font-medium">{c.category}</span>
                          <span>
                            Approved: <strong>KSh {Number(c.approved_total || 0).toLocaleString()}</strong>
                            {Number(c.pending_total || 0) > 0 && (
                              <span className="text-amber-700">
                                {' '}• Pending: KSh {Number(c.pending_total).toLocaleString()} ({c.pending_count})
                              </span>
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <h4 className="font-semibold text-xs text-kilifi-chocolate-soft mb-2">
                    Daily Expenditures (Approved vs Pending)
                  </h4>
                  {(data.dailyExpenditures || []).length === 0 ? (
                    <p className="text-xs text-kilifi-chocolate-soft">No daily expenditure entries in this period.</p>
                  ) : (
                    <div className="space-y-1.5 text-xs">
                      {(data.dailyExpenditures || []).map((d: any) => (
                        <div key={d.period} className="flex justify-between border-b border-kilifi-cream-border/60 pb-1">
                          <span className="font-medium">{d.period}</span>
                          <span>
                            Approved: <strong>KSh {Number(d.approved_total || 0).toLocaleString()}</strong>
                            {Number(d.pending_total || 0) > 0 && (
                              <span className="text-amber-700">
                                {' '}• Pending: KSh {Number(d.pending_total).toLocaleString()} ({d.pending_count})
                              </span>
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Automated Stock Recommendations */}
          <div className="rounded-2xl border border-kilifi-pink/30 bg-white p-5 shadow-sm space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <TrendingUp className="h-5 w-5 text-kilifi-pink" />
                <h3 className="font-bold text-base text-kilifi-chocolate">
                  Automated Stock Replenishment Recommendations
                </h3>
              </div>
              {data.recommendationsPreliminary && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-3 py-1 text-[11px] font-semibold text-amber-900">
                  <AlertCircle className="h-3.5 w-3.5" /> Preliminary (Limited Historical Data)
                </span>
              )}
            </div>
            {data.stockRecommendations.length === 0 ? (
              <p className="text-xs text-kilifi-chocolate-soft">
                All active products currently have sufficient stock relative to recent sales velocity.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b bg-kilifi-cream-warm text-kilifi-chocolate-soft">
                    <tr>
                      <th className="px-3 py-2">Priority</th>
                      <th className="px-3 py-2">Product / Flavour</th>
                      <th className="px-3 py-2">Status</th>
                      <th className="px-3 py-2 text-right">Sold (Period)</th>
                      <th className="px-3 py-2 text-right">Daily Velocity</th>
                      <th className="px-3 py-2 text-right">Suggested Purchase</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {data.stockRecommendations.map((rec: any) => (
                      <tr key={rec.product_id}>
                        <td className="px-3 py-2">
                          <span
                            className={`rounded-full px-2 py-0.5 font-bold ${
                              rec.priority === 'HIGH'
                                ? 'bg-red-100 text-red-700'
                                : rec.priority === 'MEDIUM'
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-blue-100 text-blue-700'
                            }`}
                          >
                            {rec.priority}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-semibold">
                          {rec.product_name}{' '}
                          <span className="font-normal text-kilifi-chocolate-soft">
                            ({rec.category_name})
                          </span>
                        </td>
                        <td className="px-3 py-2 font-semibold">{rec.current_stock_status}</td>
                        <td className="px-3 py-2 text-right">{rec.qty_sold}</td>
                        <td className="px-3 py-2 text-right">{rec.daily_velocity}/day</td>
                        <td className="px-3 py-2 text-right font-bold text-kilifi-pink">
                          {rec.suggested_packets} {rec.purchase_unit}(s) (~{rec.suggested_scoops}{' '}
                          {rec.consumption_unit}s)
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Best vs Least Selling Flavours + Plain vs Toppings */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm text-emerald-700 mb-3">Best-Selling Flavours</h3>
              <div className="space-y-2 text-xs">
                {data.bestSellingFlavours.map((f: any) => (
                  <div key={f.flavour_id} className="flex justify-between">
                    <span className="font-medium">
                      {f.flavour_name} ({f.percentage_contribution}%)
                    </span>
                    <span>
                      {f.quantity_sold} sold • <strong>KSh {f.revenue.toLocaleString()}</strong>
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm text-amber-800 mb-3">
                Least-Selling Flavours (In Stock)
              </h3>
              <div className="space-y-2 text-xs">
                {data.leastSellingFlavours.map((f: any) => (
                  <div key={f.flavour_id} className="flex justify-between">
                    <span className="font-medium">{f.flavour_name}</span>
                    <span>
                      {f.quantity_sold} sold • <strong>KSh {f.revenue.toLocaleString()}</strong>
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm text-kilifi-chocolate mb-3">
                Plain vs With Toppings
              </h3>
              <div className="space-y-2 text-xs">
                {data.plainVsToppings.length === 0 ? (
                  <p className="text-kilifi-chocolate-soft">No data yet.</p>
                ) : (
                  data.plainVsToppings.map((v: any) => (
                    <div key={v.variant} className="flex justify-between">
                      <span className="font-semibold">{v.variant}</span>
                      <span>
                        {v.quantity_sold} units •{' '}
                        <strong className="text-kilifi-pink">
                          KSh {v.revenue.toLocaleString()}
                        </strong>
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Cashier & Payment Breakdown */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm text-kilifi-chocolate mb-3">Sales per Cashier</h3>
              <div className="space-y-2 text-xs">
                {data.salesPerCashier.map((c: any) => (
                  <div
                    key={c.cashier_id}
                    className="flex justify-between border-b border-kilifi-cream-border/60 pb-1.5"
                  >
                    <span className="font-medium">
                      {c.cashier_name} ({c.username})
                    </span>
                    <span>
                      {c.orders} txns • Disc: KSh {Number(c.discounts_issued || 0).toLocaleString()} •{' '}
                      <strong>KSh {c.revenue.toLocaleString()}</strong>
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm text-kilifi-chocolate mb-3">
                Payment Method Breakdown
              </h3>
              <div className="space-y-2.5 text-xs">
                {data.paymentBreakdown.length === 0 ? (
                  <p className="text-kilifi-chocolate-soft">No payments recorded.</p>
                ) : (
                  data.paymentBreakdown.map((p: any, idx: number) => {
                    const pct =
                      totalPaymentValue > 0
                        ? Math.round((Number(p.total_amount) / totalPaymentValue) * 100)
                        : 0;
                    return (
                      <div key={idx} className="space-y-1">
                        <div className="flex justify-between">
                          <span className="font-semibold">
                            {p.method} ({p.status}) — {pct}%
                          </span>
                          <span>
                            {p.count} txns • <strong>KSh {p.total_amount.toLocaleString()}</strong>
                          </span>
                        </div>
                        <div className="h-2 w-full rounded-full bg-kilifi-cream-warm overflow-hidden">
                          <div
                            className="h-full rounded-full bg-kilifi-pink"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
