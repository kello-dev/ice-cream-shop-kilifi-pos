import { useEffect, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { CheckCircle, Download, Home, Printer, RefreshCw, RotateCcw, Search, Smartphone } from 'lucide-react';
import { apiRequest } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { loadDataCache, saveDataCache } from '../db/indexedDb';
import { ReceiptData } from '../types';
import { ReceiptModal } from '../components/ReceiptModal';
import { exportSalesReportWorkbook } from '../utils/excelExport';

export function TransactionsPage() {
  const { user } = useAuth();
  const { isOnline, pendingSales, syncNow, syncing, lastSyncedAt } = useSync();
  const [sales, setSales] = useState<any[]>([]);
  const [unmatched, setUnmatched] = useState<any[]>([]);
  const [allocTarget, setAllocTarget] = useState<any | null>(null);
  const [allocPaymentId, setAllocPaymentId] = useState('');
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [receipt, setReceipt] = useState<ReceiptData | null>(null);
  const [isCachedView, setIsCachedView] = useState(false);

  // Resume / Retry STK Push on pending M-Pesa portion
  const [stkTarget, setStkTarget] = useState<any | null>(null);
  const [stkPhone, setStkPhone] = useState('');
  const [stkConfirmPresent, setStkConfirmPresent] = useState(false);
  const [stkSubmitting, setStkSubmitting] = useState(false);
  const [stkMessage, setStkMessage] = useState('');

  const [verifyTarget, setVerifyTarget] = useState<any | null>(null);
  const [verifyRef, setVerifyRef] = useState('');
  const [verifyAmount, setVerifyAmount] = useState('');
  const [verifyPhone, setVerifyPhone] = useState('');
  const [verifyTime, setVerifyTime] = useState('');
  const [refundTarget, setRefundTarget] = useState<any | null>(null);
  const [refundReason, setRefundReason] = useState('');
  const [actionError, setActionError] = useState('');

  // In-House Outstanding Balances & Pay Later
  const [inHouseRecords, setInHouseRecords] = useState<any[]>([]);
  const [ihStatusFilter, setIhStatusFilter] = useState('ALL');
  const [ihPersonFilter, setIhPersonFilter] = useState('');
  const [ihFrom, setIhFrom] = useState('');
  const [ihTo, setIhTo] = useState('');
  const [settleTarget, setSettleTarget] = useState<any | null>(null);
  const [settleAmount, setSettleAmount] = useState('');
  const [settleMethod, setSettleMethod] = useState<'CASH' | 'MPESA'>('CASH');
  const [settleRef, setSettleRef] = useState('');
  const [settleNotes, setSettleNotes] = useState('');
  const [settleClientKey, setSettleClientKey] = useState('');
  const [settling, setSettling] = useState(false);
  const [settleError, setSettleError] = useState('');

  const canManagePayments = user?.role === 'ADMIN' || user?.role === 'MANAGER';

  const loadInHouse = async (
    status = ihStatusFilter,
    person = ihPersonFilter,
    from = ihFrom,
    to = ihTo
  ) => {
    if (!canManagePayments) return;
    if (!navigator.onLine) {
      const cached = await loadDataCache<any[]>('in_house');
      if (cached) setInHouseRecords(cached.data || []);
      return;
    }
    try {
      const params = new URLSearchParams();
      if (status && status !== 'ALL') params.set('status', status);
      if (person.trim()) params.set('person', person.trim());
      if (from) params.set('from', new Date(`${from}T00:00:00`).toISOString());
      if (to) params.set('to', new Date(`${to}T23:59:59`).toISOString());
      const qs = params.toString();
      const res = await apiRequest<{ records: any[] }>(`/payments/in-house${qs ? `?${qs}` : ''}`);
      setInHouseRecords(res.records);
      void saveDataCache('in_house', res.records).catch(() => {});
    } catch {
      const cached = await loadDataCache<any[]>('in_house');
      if (cached) setInHouseRecords(cached.data || []);
    }
  };

  const loadSales = async () => {
    setLoading(true);
    try {
      if (navigator.onLine) {
        const [salesRes, unmRes] = await Promise.all([
          apiRequest<{ sales: any[] }>('/sales?limit=200'),
          canManagePayments
            ? apiRequest<{ unmatched: any[] }>('/payments/unmatched').catch(() => ({ unmatched: [] }))
            : Promise.resolve({ unmatched: [] }),
        ]);
        setSales(salesRes.sales);
        setUnmatched(unmRes.unmatched.filter((u) => u.status === 'UNMATCHED'));
        setIsCachedView(false);
        void saveDataCache('sales', salesRes.sales).catch(() => {});
        if (canManagePayments) {
          await loadInHouse();
        }
        return;
      }
    } catch {
      // fall back to IndexedDB cache
    } finally {
      setLoading(false);
    }

    const [cachedSales, cachedIh] = await Promise.all([
      loadDataCache<any[]>('sales'),
      canManagePayments ? loadDataCache<any[]>('in_house') : Promise.resolve(undefined),
    ]);
    if (cachedSales) {
      setSales(cachedSales.data || []);
      setIsCachedView(true);
    }
    if (cachedIh) setInHouseRecords(cachedIh.data || []);
  };

  useEffect(() => {
    loadSales();
  }, [isOnline]);

  const handleVerifyPayment = async () => {
    if (!verifyTarget) return;
    setActionError('');
    try {
      await apiRequest(`/payments/${verifyTarget.payment_id}/verify`, {
        method: 'POST',
        body: JSON.stringify({
          confirmShopPhone: true,
          transactionReference: verifyRef.trim() || undefined,
          receivedAmount: verifyAmount ? Number(verifyAmount) : undefined,
        }),
      });
      setVerifyTarget(null);
      setVerifyRef('');
      setVerifyAmount('');
      await loadSales();
    } catch (err: any) {
      setActionError(err?.message || 'Verification failed');
    }
  };

  const openSettleModal = (record: any) => {
    setSettleError('');
    setSettleTarget(record);
    setSettleAmount(String(record.outstanding_balance ?? record.amount ?? ''));
    setSettleMethod('CASH');
    setSettleRef('');
    setSettleNotes('');
    setSettleClientKey(uuidv4());
  };

  const handleSettleInHouse = async (paymentId: string) => {
    const existing = inHouseRecords.find((r) => r.payment_id === paymentId);
    if (existing) {
      openSettleModal(existing);
      return;
    }
    await loadInHouse();
  };

  const handleSubmitSettleInHouse = async () => {
    if (!settleTarget || settling) return;
    setSettleError('');
    const amt = Number(settleAmount);
    const outstanding = Number(settleTarget.outstanding_balance ?? 0);
    if (!Number.isFinite(amt) || amt <= 0) {
      setSettleError('Enter a valid positive settlement amount.');
      return;
    }
    if (amt > outstanding + 0.0001) {
      setSettleError(`Amount cannot exceed outstanding balance (KSh ${outstanding.toLocaleString()}).`);
      return;
    }

    setSettling(true);
    try {
      await apiRequest(`/payments/${settleTarget.payment_id}/settle-in-house`, {
        method: 'POST',
        body: JSON.stringify({
          settledMethod: settleMethod,
          amount: amt,
          transactionReference: settleRef.trim() || undefined,
          notes: settleNotes.trim() || undefined,
          clientSettlementId: settleClientKey || undefined,
        }),
      });
      setSettleTarget(null);
      await loadSales();
    } catch (err: any) {
      setSettleError(err?.message || 'Settlement failed');
    } finally {
      setSettling(false);
    }
  };

  const handleRefund = async () => {
    if (!refundTarget) return;
    setActionError('');
    try {
      await apiRequest(`/sales/${refundTarget.id}/refund`, {
        method: 'POST',
        body: JSON.stringify({ reason: refundReason }),
      });
      setRefundTarget(null);
      setRefundReason('');
      await loadSales();
    } catch (err: any) {
      setActionError(err?.message || 'Refund failed');
    }
  };

  const handleAllocateUnmatched = async () => {
    if (!allocTarget || !allocPaymentId) return;
    setActionError('');
    try {
      await apiRequest(`/payments/unmatched/${allocTarget.id}/allocate`, {
        method: 'POST',
        body: JSON.stringify({ paymentId: allocPaymentId }),
      });
      setAllocTarget(null);
      setAllocPaymentId('');
      await loadSales();
    } catch (err: any) {
      setActionError(err?.message || 'Allocation failed');
    }
  };

  const filteredSales = sales.filter((s) => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      s.receipt_number.toLowerCase().includes(q) ||
      s.cashier_name.toLowerCase().includes(q) ||
      (s.transaction_reference || '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            Transaction History
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            {user?.role === 'CASHIER'
              ? 'Showing your terminal sales and local offline queue'
              : 'All terminal transactions, electronic payment verifications, and refunds'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="absolute left-3 top-2.5 h-4 w-4 text-kilifi-chocolate-soft" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Receipt # or Cashier..."
              className="rounded-xl border border-kilifi-cream-border bg-white pl-9 pr-3 py-2 text-sm focus:border-kilifi-pink focus:outline-none"
            />
          </div>
          <button
            onClick={() => {
              const q = search.trim().toLowerCase();
              const filteredPending = pendingSales
                .filter(
                  (p) =>
                    !q ||
                    p.receiptNumber.toLowerCase().includes(q) ||
                    p.cashierName.toLowerCase().includes(q)
                )
                .map((p) => ({
                  receipt_number: p.receiptNumber,
                  sold_at: p.soldAt,
                  terminal_id: p.terminalId,
                  cashier_name: p.cashierName,
                  subtotal: p.subtotal,
                  discount_amount: p.discountAmount,
                  tax_amount: p.taxAmount,
                  total_amount: p.totalAmount,
                  status: p.paymentMethod === 'MPESA' ? 'PENDING_PAYMENT' : 'COMPLETED',
                  payment_method: p.paymentMethod,
                  sync_status: 'PENDING SYNC',
                }));
              exportSalesReportWorkbook([...filteredPending, ...filteredSales], {
                dateRangeLabel: search ? `Search: ${search}` : 'Recent Transactions',
                isOffline: !isOnline || isCachedView,
                lastSyncedAt,
              });
            }}
            className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-800 hover:bg-emerald-100"
          >
            <Download className="h-4 w-4" /> Excel (.xlsx)
          </button>
          <button
            onClick={loadSales}
            disabled={!isOnline}
            className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-cream-border bg-white px-3 py-2 text-sm font-medium hover:bg-kilifi-cream-warm disabled:opacity-50"
          >
            <RefreshCw className="h-4 w-4" />
            Refresh
          </button>
        </div>
      </div>

      {(!isOnline || isCachedView) && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <strong>OFFLINE DATA:</strong> Showing locally cached transactions + {pendingSales.length} pending sync.
          {lastSyncedAt ? ` Last synced: ${new Date(lastSyncedAt).toLocaleString()}` : ''}
        </div>
      )}

      {/* In-House Outstanding Payments & Settlement (Admin / Manager) */}
      {canManagePayments && (
        <div className="rounded-2xl border border-amber-200 bg-white p-4 shadow-sm space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-bold text-sm text-kilifi-chocolate flex items-center gap-1.5">
                <Home className="h-4 w-4 text-amber-700" />
                In-House Outstanding Payments
              </h3>
              <p className="text-xs text-kilifi-chocolate-soft">
                Track unpaid and partially paid in-house consumption and record settlements without duplicating sales
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <select
                value={ihStatusFilter}
                onChange={(e) => {
                  setIhStatusFilter(e.target.value);
                  loadInHouse(e.target.value, ihPersonFilter, ihFrom, ihTo);
                }}
                className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-2.5 py-1.5"
              >
                <option value="ALL">All Statuses</option>
                <option value="UNPAID">Unpaid</option>
                <option value="PARTIALLY_PAID">Partially Paid</option>
                <option value="PAID">Paid</option>
              </select>
              <input
                type="text"
                value={ihPersonFilter}
                onChange={(e) => setIhPersonFilter(e.target.value)}
                placeholder="Responsible person..."
                className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-2.5 py-1.5"
              />
              <input
                type="date"
                value={ihFrom}
                onChange={(e) => setIhFrom(e.target.value)}
                className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-2 py-1.5"
              />
              <input
                type="date"
                value={ihTo}
                onChange={(e) => setIhTo(e.target.value)}
                className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-2 py-1.5"
              />
              <button
                onClick={() => loadInHouse(ihStatusFilter, ihPersonFilter, ihFrom, ihTo)}
                className="rounded-xl bg-kilifi-pink px-3 py-1.5 font-semibold text-white hover:bg-kilifi-pink-dark"
              >
                Filter
              </button>
            </div>
          </div>

          {inHouseRecords.length === 0 ? (
            <div className="text-xs text-kilifi-chocolate-soft py-2">
              No in-house consumption records match the selected filters.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-kilifi-cream-border bg-kilifi-cream-warm uppercase text-kilifi-chocolate-soft">
                  <tr>
                    <th className="px-3 py-2">Person</th>
                    <th className="px-3 py-2">Reference</th>
                    <th className="px-3 py-2">Date</th>
                    <th className="px-3 py-2">Items</th>
                    <th className="px-3 py-2">Original</th>
                    <th className="px-3 py-2">Paid</th>
                    <th className="px-3 py-2">Outstanding</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-kilifi-cream-border">
                  {inHouseRecords.map((r) => (
                    <tr key={r.payment_id} className="hover:bg-kilifi-cream-warm/40">
                      <td className="px-3 py-2 font-semibold text-kilifi-chocolate">
                        {r.in_house_person}
                      </td>
                      <td className="px-3 py-2 font-mono">{r.receipt_number}</td>
                      <td className="px-3 py-2">{new Date(r.sold_at).toLocaleString()}</td>
                      <td className="px-3 py-2 max-w-[180px] truncate">
                        {(r.items || [])
                          .map((i: any) => `${i.quantity}x ${i.product_name_snapshot}`)
                          .join(', ')}
                      </td>
                      <td className="px-3 py-2">KSh {r.original_value.toLocaleString()}</td>
                      <td className="px-3 py-2 text-emerald-700 font-semibold">
                        KSh {r.amount_paid.toLocaleString()}
                      </td>
                      <td className="px-3 py-2 text-amber-800 font-bold">
                        KSh {r.outstanding_balance.toLocaleString()}
                      </td>
                      <td className="px-3 py-2">
                        <span
                          className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            r.in_house_status === 'PAID'
                              ? 'bg-emerald-100 text-emerald-800'
                              : r.in_house_status === 'PARTIALLY_PAID'
                              ? 'bg-blue-100 text-blue-800'
                              : 'bg-amber-100 text-amber-900'
                          }`}
                        >
                          {r.in_house_status}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right">
                        {r.outstanding_balance > 0 ? (
                          <button
                            onClick={() => openSettleModal(r)}
                            className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                          >
                            Record Payment
                          </button>
                        ) : (
                          <span className="text-[11px] text-emerald-700 font-medium">Settled</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Unmatched M-Pesa Payments Queue (Admin / Manager) */}
      {canManagePayments && unmatched.length > 0 && (
        <div className="rounded-2xl border border-kilifi-pink/30 bg-kilifi-pink-light/30 p-4 space-y-3">
          <div>
            <h3 className="font-bold text-sm text-kilifi-pink">
              Unmatched M-Pesa Payments ({unmatched.length})
            </h3>
            <p className="text-xs text-kilifi-chocolate-soft">
              Buy Goods C2B payments that could not be matched automatically. Review and allocate to a pending sale.
            </p>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {unmatched.map((u) => (
              <div key={u.id} className="rounded-xl bg-white p-3 border border-kilifi-cream-border text-xs space-y-1">
                <div className="flex justify-between font-bold">
                  <span className="font-mono">{u.trans_id}</span>
                  <span className="text-kilifi-pink">KSh {u.trans_amount.toLocaleString()}</span>
                </div>
                <div className="text-kilifi-chocolate-soft">
                  {[u.first_name, u.last_name].filter(Boolean).join(' ') || 'Customer'} •{' '}
                  {u.msisdn || 'No phone'}
                </div>
                {u.bill_ref_number && (
                  <div className="text-kilifi-chocolate-soft">Ref: {u.bill_ref_number}</div>
                )}
                <button
                  onClick={() => {
                    setActionError('');
                    const matchingPending = sales
                      .flatMap((s) => (s.payments || []).map((p: any) => ({ ...p, receipt_number: s.receipt_number })))
                      .filter((p: any) => p.method === 'MPESA' && p.status === 'PENDING');
                    setAllocPaymentId(matchingPending[0]?.id || '');
                    setAllocTarget(u);
                  }}
                  className="mt-1 rounded-lg bg-kilifi-pink px-2.5 py-1 text-xs font-semibold text-white hover:bg-kilifi-pink-dark"
                >
                  Allocate to Pending Sale
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Pending Offline Queue */}
      {pendingSales.length > 0 && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="font-bold text-sm text-amber-900">
                Pending Offline Synchronization ({pendingSales.length})
              </h3>
              <p className="text-xs text-amber-800">
                These cash sales are safely stored in IndexedDB and will sync automatically when online.
              </p>
            </div>
            <button
              onClick={() => syncNow(true)}
              disabled={!isOnline || syncing}
              className="rounded-xl bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
            >
              {syncing ? 'Syncing...' : 'Sync Now'}
            </button>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {pendingSales.map((p) => (
              <div key={p.clientTxId} className="rounded-xl bg-white p-3 border border-amber-200 text-xs space-y-1">
                <div className="flex justify-between font-bold">
                  <span>{p.receiptNumber}</span>
                  <span>KSh {p.totalAmount.toLocaleString()}</span>
                </div>
                <div className="text-kilifi-chocolate-soft">
                  {new Date(p.soldAt).toLocaleString()} • CASH
                </div>
                {p.lastError && <div className="text-red-600">{p.lastError}</div>}
                <button
                  onClick={() =>
                    setReceipt({
                      receiptNumber: p.receiptNumber,
                      soldAt: p.soldAt,
                      terminalId: p.terminalId,
                      cashierName: p.cashierName,
                      items: p.items,
                      subtotal: p.subtotal,
                      discountAmount: p.discountAmount,
                      taxRate: p.taxRate,
                      taxAmount: p.taxAmount,
                      totalAmount: p.totalAmount,
                      paymentMethod: 'CASH',
                      paymentStatus: 'PAID',
                      amountTendered: p.amountTendered,
                      changeGiven: p.changeGiven,
                      createdOffline: true,
                    })
                  }
                  className="inline-flex items-center gap-1 text-kilifi-pink font-semibold hover:underline pt-1"
                >
                  <Printer className="h-3.5 w-3.5" /> Print Receipt
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Server Sales Table */}
      <div className="rounded-2xl border border-kilifi-cream-border bg-white shadow-sm overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-kilifi-cream-border bg-kilifi-cream-warm text-xs uppercase text-kilifi-chocolate-soft">
            <tr>
              <th className="px-4 py-3">Receipt</th>
              <th className="px-4 py-3">Date & Terminal</th>
              <th className="px-4 py-3">Cashier</th>
              <th className="px-4 py-3">Items</th>
              <th className="px-4 py-3">Payment</th>
              <th className="px-4 py-3">Total</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-kilifi-cream-border">
            {loading ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  Loading transactions...
                </td>
              </tr>
            ) : filteredSales.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                  No transactions found.
                </td>
              </tr>
            ) : (
              filteredSales.map((s) => (
                <tr key={s.id} className="hover:bg-kilifi-cream-warm/40">
                  <td className="px-4 py-3 font-mono text-xs font-semibold">
                    {s.receipt_number}
                    {s.created_offline && (
                      <span className="ml-1.5 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-700">
                        OFFLINE
                      </span>
                    )}
                    {s.sync_status === 'CONFLICT' && (
                      <span className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-800">
                        CONFLICT
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <div>{new Date(s.sold_at).toLocaleString()}</div>
                    <div className="text-kilifi-chocolate-soft">{s.terminal_id}</div>
                  </td>
                  <td className="px-4 py-3 text-xs font-medium">{s.cashier_name}</td>
                  <td className="px-4 py-3 text-xs">
                    {s.items.map((it: any) => (
                      <div key={it.id}>
                        {it.quantity}x {it.product_name_snapshot}
                        {it.flavour_name_snapshot &&
                        it.flavour_name_snapshot !== it.product_name_snapshot
                          ? ` (${it.flavour_name_snapshot})`
                          : ''}
                        {it.has_toppings ? ' + Toppings' : ''}
                      </div>
                    ))}
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <div className="font-semibold">{s.payment_method}</div>
                    <div
                      className={`text-[11px] font-semibold ${
                        s.payment_status === 'PAID'
                          ? 'text-emerald-700'
                          : s.payment_status === 'PENDING'
                          ? 'text-amber-700'
                          : 'text-red-700'
                      }`}
                    >
                      {s.payment_method?.includes('MPESA')
                        ? s.payment_status === 'PAID'
                          ? 'CONFIRMED'
                          : 'NOT CONFIRMED'
                        : s.payment_status}
                    </div>
                    {s.transaction_reference && (
                      <div className="text-[11px] text-kilifi-chocolate-soft">
                        Ref: {s.transaction_reference}
                      </div>
                    )}
                    {(s.payments || [])
                      .filter((p: any) => p.method === 'IN_HOUSE')
                      .map((p: any) => (
                        <div key={p.id} className="text-[11px] text-amber-800">
                          Person: <strong>{p.in_house_person}</strong> •{' '}
                          {p.in_house_settled ? `Settled (${p.in_house_settled_method})` : 'Outstanding'}
                        </div>
                      ))}
                  </td>
                  <td className="px-4 py-3 font-bold">
                    KSh {s.total_amount.toLocaleString()}
                    {s.discount_amount > 0 && (
                      <div className="text-[11px] font-normal text-kilifi-pink">
                        Disc: -{s.discount_amount.toLocaleString()}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <span
                      className={`inline-block rounded-full px-2.5 py-0.5 font-semibold ${
                        s.status === 'COMPLETED'
                          ? 'bg-emerald-50 text-emerald-700'
                          : s.status === 'PENDING_PAYMENT'
                          ? 'bg-amber-50 text-amber-800'
                          : 'bg-red-50 text-red-700'
                      }`}
                    >
                      {s.status}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right space-x-2 whitespace-nowrap">
                    <button
                      onClick={() =>
                        setReceipt({
                          receiptNumber: s.receipt_number,
                          soldAt: s.sold_at,
                          terminalId: s.terminal_id,
                          cashierName: s.cashier_name,
                          items: s.items.map((it: any) => ({
                            productName: it.product_name_snapshot,
                            flavourName: it.flavour_name_snapshot,
                            hasToppings: it.has_toppings,
                            quantity: it.quantity,
                            unitPrice: it.unit_price,
                            lineTotal: it.line_total,
                          })),
                          subtotal: s.subtotal,
                          discountAmount: s.discount_amount,
                          taxRate: s.tax_rate,
                          taxAmount: s.tax_amount,
                          totalAmount: s.total_amount,
                          paymentMethod: s.payment_method,
                          paymentStatus: s.payment_status,
                          transactionReference: s.transaction_reference,
                          amountTendered: s.amount_tendered,
                          changeGiven: s.change_given,
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-kilifi-cream-border px-2.5 py-1 text-xs font-medium hover:bg-kilifi-cream-warm"
                    >
                      <Printer className="h-3.5 w-3.5" /> Receipt
                    </button>

                    {isOnline &&
                      (s.payments || []).some(
                        (p: any) => p.method === 'MPESA' && p.status !== 'PAID'
                      ) && (
                        <button
                          onClick={() => {
                            const pendingLeg = (s.payments || []).find(
                              (p: any) => p.method === 'MPESA' && p.status !== 'PAID'
                            );
                            if (pendingLeg) {
                              setStkMessage('');
                              setActionError('');
                              setStkPhone(pendingLeg.payer_phone || '');
                              setStkConfirmPresent(false);
                              setStkTarget({
                                saleId: s.id,
                                receiptNumber: s.receipt_number,
                                payment: pendingLeg,
                              });
                            }
                          }}
                          className="inline-flex items-center gap-1 rounded-lg bg-kilifi-pink px-2.5 py-1 text-xs font-semibold text-white hover:bg-kilifi-pink-dark"
                        >
                          <Smartphone className="h-3.5 w-3.5" /> STK Push
                        </button>
                      )}

                    {canManagePayments && s.payment_status === 'PENDING' && (
                      <button
                        onClick={() => {
                          setActionError('');
                          const pendingLeg = (s.payments || []).find((p: any) => p.status === 'PENDING');
                          setVerifyAmount(String(pendingLeg?.amount ?? s.total_amount));
                          setVerifyPhone(pendingLeg?.payer_phone || '');
                          setVerifyTarget({
                            ...s,
                            payment_id: pendingLeg?.id || s.payment_id,
                            expected_leg_amount: pendingLeg?.amount ?? s.total_amount,
                          });
                        }}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-emerald-700"
                      >
                        <CheckCircle className="h-3.5 w-3.5" /> Verify
                      </button>
                    )}

                    {canManagePayments &&
                      (s.payments || []).some((p: any) => p.method === 'IN_HOUSE' && !p.in_house_settled) && (
                        <button
                          onClick={() => {
                            const ih = (s.payments || []).find(
                              (p: any) => p.method === 'IN_HOUSE' && !p.in_house_settled
                            );
                            if (ih) handleSettleInHouse(ih.id);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-amber-700"
                        >
                          Settle In-House
                        </button>
                      )}

                    {canManagePayments && s.status === 'COMPLETED' && (
                      <button
                        onClick={() => {
                          setActionError('');
                          setRefundTarget(s);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50"
                      >
                        <RotateCcw className="h-3.5 w-3.5" /> Refund
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Simplified M-Pesa Payment Confirmation Modal */}
      {verifyTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">Confirm M-Pesa Payment</h3>
            <p className="text-xs text-kilifi-chocolate-soft">
              Receipt <strong>{verifyTarget.receipt_number}</strong> • Expected:{' '}
              <strong>KSh {(verifyTarget.expected_leg_amount ?? verifyTarget.total_amount).toLocaleString()}</strong>
            </p>
            <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
              Confirm only after verifying the payment on the shop&apos;s registered M-Pesa receiving phone.
            </div>
            {actionError && (
              <div className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">{actionError}</div>
            )}
            <div className="space-y-2.5 text-sm">
              <input
                type="text"
                value={verifyRef}
                onChange={(e) => setVerifyRef(e.target.value)}
                placeholder="M-Pesa Code (Optional, e.g. UBK123XYZ)"
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
              <input
                type="number"
                value={verifyAmount}
                onChange={(e) => setVerifyAmount(e.target.value)}
                placeholder="Amount Received (KSh)"
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setVerifyTarget(null)}
                className="rounded-xl px-4 py-2 text-sm text-kilifi-chocolate-soft"
              >
                Cancel
              </button>
              <button
                onClick={handleVerifyPayment}
                className="rounded-xl bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700"
              >
                Mark CONFIRMED
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Refund Modal */}
      {refundTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg text-red-700">Refund Sale</h3>
            <p className="text-xs text-kilifi-chocolate-soft">
              Receipt <strong>{refundTarget.receipt_number}</strong> • KSh{' '}
              {refundTarget.total_amount.toLocaleString()}
            </p>
            {actionError && (
              <div className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">{actionError}</div>
            )}
            <input
              type="text"
              value={refundReason}
              onChange={(e) => setRefundReason(e.target.value)}
              placeholder="Reason for refund (required)"
              className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setRefundTarget(null)}
                className="rounded-xl px-4 py-2 text-sm text-kilifi-chocolate-soft"
              >
                Cancel
              </button>
              <button
                onClick={handleRefund}
                className="rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700"
              >
                Process Refund
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Allocate Unmatched M-Pesa Modal */}
      {allocTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg">Allocate M-Pesa {allocTarget.trans_id}</h3>
            <p className="text-xs text-kilifi-chocolate-soft">
              Amount received: <strong>KSh {allocTarget.trans_amount.toLocaleString()}</strong>
            </p>
            {actionError && (
              <div className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">{actionError}</div>
            )}
            <select
              value={allocPaymentId}
              onChange={(e) => setAllocPaymentId(e.target.value)}
              className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
            >
              <option value="">Select pending M-Pesa payment...</option>
              {sales
                .flatMap((s) =>
                  (s.payments || []).map((p: any) => ({
                    ...p,
                    receipt_number: s.receipt_number,
                  }))
                )
                .filter((p: any) => p.method === 'MPESA' && p.status === 'PENDING')
                .map((p: any) => (
                  <option key={p.id} value={p.id}>
                    {p.receipt_number} — KSh {p.amount.toLocaleString()}
                  </option>
                ))}
            </select>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setAllocTarget(null)}
                className="rounded-xl px-4 py-2 text-sm text-kilifi-chocolate-soft"
              >
                Cancel
              </button>
              <button
                onClick={handleAllocateUnmatched}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white"
              >
                Confirm Allocation
              </button>
            </div>
          </div>
        </div>
      )}

      {settleTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg text-kilifi-chocolate">
              Record In-House Payment
            </h3>
            <div className="rounded-xl bg-kilifi-cream-warm p-3 text-xs space-y-1">
              <div>
                Responsible Person: <strong>{settleTarget.in_house_person}</strong>
              </div>
              <div>
                Receipt #: <strong className="font-mono">{settleTarget.receipt_number}</strong>
              </div>
              <div>
                Original: <strong>KSh {settleTarget.original_value.toLocaleString()}</strong> • Paid:{' '}
                <strong>KSh {settleTarget.amount_paid.toLocaleString()}</strong> • Outstanding:{' '}
                <strong className="text-amber-800">
                  KSh {settleTarget.outstanding_balance.toLocaleString()}
                </strong>
              </div>
            </div>

            {settleError && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {settleError}
              </div>
            )}

            <div className="space-y-3 text-sm">
              <div>
                <label className="block text-xs font-semibold mb-1">
                  Payment Amount (Full or Partial, max KSh {settleTarget.outstanding_balance})
                </label>
                <input
                  type="number"
                  min="1"
                  max={settleTarget.outstanding_balance}
                  step="0.01"
                  value={settleAmount}
                  onChange={(e) => setSettleAmount(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Payment Method</label>
                <select
                  value={settleMethod}
                  onChange={(e) => setSettleMethod(e.target.value as 'CASH' | 'MPESA')}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                >
                  <option value="CASH">CASH</option>
                  <option value="MPESA">M-Pesa</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">
                  Transaction Reference (Optional)
                </label>
                <input
                  type="text"
                  value={settleRef}
                  onChange={(e) => setSettleRef(e.target.value)}
                  placeholder="e.g. M-Pesa receipt code"
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Notes (Optional)</label>
                <input
                  type="text"
                  value={settleNotes}
                  onChange={(e) => setSettleNotes(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setSettleTarget(null)}
                disabled={settling}
                className="rounded-xl px-4 py-2 text-sm text-kilifi-chocolate-soft disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={handleSubmitSettleInHouse}
                disabled={settling}
                className="rounded-xl bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {settling ? 'Recording...' : 'Confirm Payment'}
              </button>
            </div>
          </div>
        </div>
      )}

      {stkTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <h3 className="font-bold text-lg text-kilifi-chocolate">
              M-Pesa STK Push — {stkTarget.receiptNumber}
            </h3>
            <p className="text-xs text-kilifi-chocolate-soft">
              Amount due: <strong>KSh {Number(stkTarget.payment.amount).toLocaleString()}</strong>
            </p>
            {actionError && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {actionError}
              </div>
            )}
            {stkMessage && (
              <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-800">
                {stkMessage}
              </div>
            )}
            <div className="space-y-3 text-sm">
              <div>
                <label className="block text-xs font-semibold mb-1">Customer M-Pesa Phone</label>
                <input
                  type="tel"
                  value={stkPhone}
                  onChange={(e) => setStkPhone(e.target.value)}
                  placeholder="0712345678"
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <label className="flex items-start gap-2 text-xs text-kilifi-chocolate">
                <input
                  type="checkbox"
                  checked={stkConfirmPresent}
                  onChange={(e) => setStkConfirmPresent(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  I confirm the customer is present and ready to enter their M-Pesa PIN for KSh{' '}
                  {Number(stkTarget.payment.amount).toLocaleString()}.
                </span>
              </label>
            </div>
            <div className="flex flex-wrap justify-end gap-2 pt-2">
              <button
                onClick={() => setStkTarget(null)}
                disabled={stkSubmitting}
                className="rounded-xl px-3 py-2 text-xs text-kilifi-chocolate-soft"
              >
                Close
              </button>
              {stkTarget.payment.checkout_request_id && (
                <button
                  onClick={async () => {
                    setStkSubmitting(true);
                    setActionError('');
                    try {
                      const res = await apiRequest<{ status: string; gatewayResponse?: string }>(
                        `/payments/${stkTarget.payment.id}/check-paystack`,
                        { method: 'POST' }
                      );
                      if (res.status === 'PAID') {
                        setStkMessage('Payment confirmed as PAID!');
                        await loadSales();
                      } else {
                        setStkMessage(`Current status: ${res.status} (${res.gatewayResponse || 'awaiting PIN'})`);
                      }
                    } catch (err: any) {
                      setActionError(err?.message || 'Status check failed');
                    } finally {
                      setStkSubmitting(false);
                    }
                  }}
                  disabled={stkSubmitting}
                  className="rounded-xl border border-kilifi-cream-border px-3 py-2 text-xs font-semibold hover:bg-kilifi-cream"
                >
                  Check Status
                </button>
              )}
              <button
                onClick={async () => {
                  if (!stkConfirmPresent) {
                    setActionError('Please confirm the customer is present before sending STK Push.');
                    return;
                  }
                  setStkSubmitting(true);
                  setActionError('');
                  setStkMessage('');
                  try {
                    const res = await apiRequest<{ stkResult: { customerMessage?: string; error?: string } }>(
                      `/payments/${stkTarget.payment.id}/initiate-stk`,
                      {
                        method: 'POST',
                        body: JSON.stringify({
                          mpesaPhone: stkPhone,
                          confirmCustomerPresent: true,
                          forceRetry: Boolean(stkTarget.payment.checkout_request_id),
                        }),
                      }
                    );
                    setStkMessage(
                      res.stkResult?.customerMessage ||
                        res.stkResult?.error ||
                        'STK Push prompt sent to customer phone.'
                    );
                    await loadSales();
                  } catch (err: any) {
                    setActionError(err?.message || 'Failed to send STK Push');
                  } finally {
                    setStkSubmitting(false);
                  }
                }}
                disabled={stkSubmitting || !stkConfirmPresent}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-xs font-semibold text-white hover:bg-kilifi-pink-dark disabled:opacity-50"
              >
                {stkSubmitting
                  ? 'Sending...'
                  : stkTarget.payment.checkout_request_id
                  ? 'Retry STK Push'
                  : 'Send STK Push'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ReceiptModal receipt={receipt} onClose={() => setReceipt(null)} />
    </div>
  );
}
