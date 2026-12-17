import { useEffect, useMemo, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { CheckCircle2, Download, Plus, Receipt, XCircle } from 'lucide-react';
import { apiRequest } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { enqueueOfflineExpenditure, loadDataCache, saveDataCache } from '../db/indexedDb';
import { exportExpendituresWorkbook } from '../utils/excelExport';

const CATEGORIES = [
  'Packaging',
  'Tumblers & Cups',
  'Khaki Bags & Serviettes',
  'KPLC Tokens & Utilities',
  'Cleaning Materials',
  'Shop Maintenance',
  'Other Operating Expense',
];

export function ExpendituresPage() {
  const { user } = useAuth();
  const { isOnline, pendingExpenditures, lastSyncedAt, refreshPending } = useSync();
  const isAdmin = user?.role === 'ADMIN';
  const isSupervisor = user?.role === 'ADMIN' || user?.role === 'MANAGER';
  const [isCachedView, setIsCachedView] = useState(false);
  const [cacheUpdatedAt, setCacheUpdatedAt] = useState<string | null>(null);

  const [tab, setTab] = useState<'LIST' | 'REPORTS'>('LIST');
  const [expenditures, setExpenditures] = useState<any[]>([]);
  const [reportData, setReportData] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  // Filters
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [personFilter, setPersonFilter] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  // Capture modal
  const [showModal, setShowModal] = useState(false);
  const [purchasedByName, setPurchasedByName] = useState(user?.full_name || '');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState(CATEGORIES[0]);
  const [quantity, setQuantity] = useState('1');
  const [unitOfMeasure, setUnitOfMeasure] = useState('pcs');
  const [unitCost, setUnitCost] = useState('');
  const [receiptReference, setReceiptReference] = useState('');
  const [notes, setNotes] = useState('');
  const [clientExpenseId, setClientExpenseId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState('');

  const loadData = async () => {
    setLoading(true);
    setError('');
    try {
      if (navigator.onLine) {
        const params = new URLSearchParams();
        if (statusFilter !== 'ALL') params.set('status', statusFilter);
        if (categoryFilter) params.set('category', categoryFilter);
        if (personFilter.trim()) params.set('purchasedBy', personFilter.trim());
        if (from) params.set('from', new Date(`${from}T00:00:00`).toISOString());
        if (to) params.set('to', new Date(`${to}T23:59:59`).toISOString());
        const qs = params.toString();

        const [listRes, repRes] = await Promise.all([
          apiRequest<{ expenditures: any[] }>(`/expenditures${qs ? `?${qs}` : ''}`),
          isSupervisor
            ? apiRequest(`/expenditures/reports${qs ? `?${qs}` : ''}`).catch(() => null)
            : Promise.resolve(null),
        ]);
        setExpenditures(listRes.expenditures);
        setReportData(repRes);
        setIsCachedView(false);
        setCacheUpdatedAt(new Date().toISOString());
        void saveDataCache('expenditures', listRes.expenditures).catch(() => {});
        return;
      }
    } catch {
      // Fallback to IndexedDB cache
    } finally {
      setLoading(false);
    }

    const cached = await loadDataCache<any[]>('expenditures');
    if (cached) {
      setExpenditures(cached.data || []);
      setIsCachedView(true);
      setCacheUpdatedAt(cached.updatedAt);
    } else {
      setExpenditures([]);
      setIsCachedView(true);
    }
  };

  useEffect(() => {
    loadData();
  }, [isOnline]);

  const displayedExpenditures = useMemo(() => {
    const fromMs = from ? new Date(`${from}T00:00:00`).getTime() : null;
    const toMs = to ? new Date(`${to}T23:59:59.999`).getTime() : null;
    const offlineRows = pendingExpenditures
      .filter((e) => {
        if (statusFilter !== 'ALL' && statusFilter !== 'PENDING_APPROVAL') return false;
        if (categoryFilter && e.category.toLowerCase() !== categoryFilter.toLowerCase()) return false;
        if (
          personFilter.trim() &&
          !e.purchasedByName.toLowerCase().includes(personFilter.trim().toLowerCase())
        ) {
          return false;
        }
        const t = new Date(e.submittedAt).getTime();
        if (fromMs !== null && t < fromMs) return false;
        if (toMs !== null && t > toMs) return false;
        return true;
      })
      .map((e) => ({
        id: e.clientExpenseId,
        purchased_by_name: e.purchasedByName,
        description: e.description,
        category: e.category,
        quantity: e.quantity,
        unit_of_measure: e.unitOfMeasure,
        unit_cost: e.unitCost,
        total_cost: e.totalCost,
        receipt_reference: e.receiptReference,
        notes: e.notes,
        status: 'PENDING_APPROVAL',
        submitted_at: e.submittedAt,
        submitted_by_name: e.submittedByName,
        is_offline_pending: true,
      }));
    return [...offlineRows, ...expenditures];
  }, [pendingExpenditures, expenditures, statusFilter, categoryFilter, personFilter, from, to]);

  const handleExportExcel = async () => {
    await exportExpendituresWorkbook(displayedExpenditures, {
      dateRangeLabel: from || to ? `${from || 'Start'} to ${to || 'Today'}` : 'All Dates',
      statusFilterLabel: statusFilter,
      isOffline: !isOnline || isCachedView,
      lastSyncedAt: cacheUpdatedAt || lastSyncedAt,
    });
  };

  const openModal = () => {
    setModalError('');
    setSuccessMsg('');
    setPurchasedByName(user?.full_name || '');
    setDescription('');
    setCategory(CATEGORIES[0]);
    setQuantity('1');
    setUnitOfMeasure('pcs');
    setUnitCost('');
    setReceiptReference('');
    setNotes('');
    setClientExpenseId(uuidv4());
    setShowModal(true);
  };

  const liveTotal = Number((Number(quantity || 0) * Number(unitCost || 0)).toFixed(2));

  const handleSubmitExpense = async () => {
    if (submitting) return;
    setModalError('');
    const qty = Number(quantity);
    const cost = Number(unitCost);
    if (!purchasedByName.trim() || !description.trim()) {
      setModalError('Purchaser name and expense description are required.');
      return;
    }
    if (!Number.isFinite(qty) || qty <= 0) {
      setModalError('Quantity must be greater than 0.');
      return;
    }
    if (!Number.isFinite(cost) || cost < 0) {
      setModalError('Cost per unit must be 0 or greater.');
      return;
    }

    setSubmitting(true);
    try {
      if (!navigator.onLine) {
        await enqueueOfflineExpenditure({
          clientExpenseId,
          purchasedByName: purchasedByName.trim(),
          description: description.trim(),
          category,
          quantity: qty,
          unitOfMeasure: unitOfMeasure.trim() || 'pcs',
          unitCost: cost,
          totalCost: liveTotal,
          receiptReference: receiptReference.trim() || undefined,
          notes: notes.trim() || undefined,
          submittedAt: new Date().toISOString(),
          submittedByName: user?.full_name || 'Staff',
          syncStatus: 'PENDING',
        });
        await refreshPending();
        setShowModal(false);
        setSuccessMsg('Daily expenditure saved offline (PENDING SYNC — Admin approval still required when online).');
        return;
      }

      await apiRequest('/expenditures', {
        method: 'POST',
        body: JSON.stringify({
          purchasedByName: purchasedByName.trim(),
          description: description.trim(),
          category,
          quantity: qty,
          unitOfMeasure: unitOfMeasure.trim() || 'pcs',
          unitCost: cost,
          receiptReference: receiptReference.trim() || undefined,
          notes: notes.trim() || undefined,
          clientExpenseId,
        }),
      });
      setShowModal(false);
      setSuccessMsg('Daily expenditure submitted for ADMIN approval.');
      await loadData();
    } catch (err: any) {
      setModalError(err?.message || 'Failed to submit expenditure');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReview = async (id: string, action: 'approve' | 'reject') => {
    const note = window.prompt(
      action === 'approve'
        ? 'Optional approval note:'
        : 'Enter reason for rejecting this expenditure:'
    );
    if (note === null) return;
    setError('');
    try {
      await apiRequest(`/expenditures/${id}/${action}`, {
        method: 'POST',
        body: JSON.stringify({ note: note.trim() || undefined }),
      });
      setSuccessMsg(
        action === 'approve' ? 'Expenditure approved.' : 'Expenditure rejected and preserved in audit log.'
      );
      await loadData();
    } catch (err: any) {
      setError(err?.message || `Failed to ${action} expenditure`);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
            Daily Expenditure Management
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            Record shop operating expenses (packaging, KPLC tokens, cleaning) separately from stock inventory
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={handleExportExcel}
            className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2 text-sm font-semibold text-emerald-800 hover:bg-emerald-100"
          >
            <Download className="h-4 w-4" /> Download Excel (.xlsx)
          </button>
          <button
            onClick={openModal}
            className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
          >
            <Plus className="h-4 w-4" /> Record Daily Expense
          </button>
        </div>
      </div>

      {(!isOnline || isCachedView) && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <strong>OFFLINE DATA:</strong> Showing locally cached expenditures
          {pendingExpenditures.length > 0 ? ` + ${pendingExpenditures.length} pending sync (unapproved)` : ''}.
          {cacheUpdatedAt ? ` Last synced: ${new Date(cacheUpdatedAt).toLocaleString()}` : ''}
        </div>
      )}

      {error && (
        <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-2.5 text-sm text-red-700">
          {error}
        </div>
      )}
      {successMsg && (
        <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-2.5 text-sm font-medium text-emerald-800">
          {successMsg}
        </div>
      )}

      {isSupervisor && (
        <div className="flex gap-2 border-b border-kilifi-cream-border pb-2">
          <button
            onClick={() => setTab('LIST')}
            className={`rounded-xl px-4 py-1.5 text-xs font-semibold ${
              tab === 'LIST' ? 'bg-kilifi-pink text-white' : 'bg-white border border-kilifi-cream-border'
            }`}
          >
            Expense Log & Approvals
          </button>
          <button
            onClick={() => setTab('REPORTS')}
            className={`rounded-xl px-4 py-1.5 text-xs font-semibold ${
              tab === 'REPORTS' ? 'bg-kilifi-pink text-white' : 'bg-white border border-kilifi-cream-border'
            }`}
          >
            Expenditure Reports
          </button>
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-kilifi-cream-border bg-white p-3 text-xs">
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-2.5 py-1.5"
        >
          <option value="ALL">All Statuses</option>
          <option value="PENDING_APPROVAL">Pending Approval</option>
          <option value="APPROVED">Approved</option>
          <option value="REJECTED">Rejected</option>
        </select>
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-2.5 py-1.5"
        >
          <option value="">All Categories</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <input
          type="text"
          value={personFilter}
          onChange={(e) => setPersonFilter(e.target.value)}
          placeholder="Purchased by..."
          className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-2.5 py-1.5"
        />
        <input
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-2 py-1.5"
        />
        <input
          type="date"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-2 py-1.5"
        />
        <button
          onClick={loadData}
          className="rounded-xl bg-kilifi-pink px-3 py-1.5 font-semibold text-white hover:bg-kilifi-pink-dark"
        >
          Apply
        </button>
      </div>

      {tab === 'REPORTS' && reportData ? (
        <div className="space-y-4">
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900">
            <strong>Approval Rule:</strong> Only <strong>APPROVED</strong> expenditures are included in Approved Expenditure totals and the daily/category/person breakdowns below.{' '}
            {Number(reportData.totals.pending_count || 0) > 0
              ? `Currently ${reportData.totals.pending_count} record(s) totaling KSh ${Number(reportData.totals.pending_total || 0).toLocaleString()} are Pending Approval and excluded until an authorized Admin approves them.`
              : 'Pending and Rejected records remain visible in the summary cards and list below for audit.'}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/50 p-4">
              <div className="text-xs font-semibold text-emerald-800">Total Approved Expenditure</div>
              <div className="mt-1 text-xl font-bold text-emerald-700">
                KSh {Number(reportData.totals.approved_total).toLocaleString()}
              </div>
              <div className="text-[11px] text-emerald-800 mt-1">
                {reportData.totals.approved_count} approved record(s)
              </div>
            </div>
            <div className="rounded-2xl border border-amber-200 bg-amber-50/60 p-4">
              <div className="text-xs font-semibold text-amber-900">Pending Approval</div>
              <div className="mt-1 text-xl font-bold text-amber-800">
                KSh {Number(reportData.totals.pending_total).toLocaleString()}
              </div>
              <div className="text-[11px] text-amber-800 mt-1">
                {reportData.totals.pending_count} pending (excluded from approved total)
              </div>
            </div>
            <div className="rounded-2xl border border-red-200 bg-red-50/50 p-4">
              <div className="text-xs font-semibold text-red-800">Rejected Expenses</div>
              <div className="mt-1 text-xl font-bold text-red-700">
                KSh {Number(reportData.totals.rejected_total).toLocaleString()}
              </div>
              <div className="text-[11px] text-red-800 mt-1">
                {reportData.totals.rejected_count} rejected (audit preserved)
              </div>
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm mb-2">Approved Expenditure by Category</h3>
              <div className="space-y-1.5 text-xs">
                {reportData.categoryBreakdown.map((c: any) => (
                  <div key={c.category} className="flex justify-between border-b py-1.5">
                    <span>
                      {c.category} ({c.count})
                    </span>
                    <strong>KSh {Number(c.total).toLocaleString()}</strong>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm mb-2">Approved Expenditure by Person</h3>
              <div className="space-y-1.5 text-xs">
                {reportData.byPerson.map((p: any) => (
                  <div key={p.purchased_by_name} className="flex justify-between border-b py-1.5">
                    <span>
                      {p.purchased_by_name} ({p.count})
                    </span>
                    <strong>KSh {Number(p.total).toLocaleString()}</strong>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm mb-2">Daily Approved Expenditure</h3>
              <div className="space-y-1.5 text-xs">
                {reportData.dailyExpenditure.map((d: any) => (
                  <div key={d.period} className="flex justify-between border-b py-1.5">
                    <span>{d.period}</span>
                    <strong>KSh {Number(d.total).toLocaleString()}</strong>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-kilifi-cream-border bg-white p-4 shadow-sm">
              <h3 className="font-bold text-sm mb-2">Weekly / Monthly Approved Expenditure</h3>
              <div className="space-y-1.5 text-xs">
                {reportData.weeklyExpenditure.map((w: any) => (
                  <div key={w.period} className="flex justify-between border-b py-1.5">
                    <span>Week {w.period}</span>
                    <strong>KSh {Number(w.total).toLocaleString()}</strong>
                  </div>
                ))}
                {reportData.monthlyExpenditure.map((m: any) => (
                  <div key={m.period} className="flex justify-between border-b py-1.5 text-kilifi-pink">
                    <span>Month {m.period}</span>
                    <strong>KSh {Number(m.total).toLocaleString()}</strong>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="rounded-2xl border border-kilifi-cream-border bg-white shadow-sm overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-kilifi-cream-border bg-kilifi-cream-warm text-xs uppercase text-kilifi-chocolate-soft">
              <tr>
                <th className="px-4 py-3">Date & Time</th>
                <th className="px-4 py-3">Purchased By</th>
                <th className="px-4 py-3">Description & Category</th>
                <th className="px-4 py-3">Qty</th>
                <th className="px-4 py-3">Unit Cost</th>
                <th className="px-4 py-3">Total Cost</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Approval</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-kilifi-cream-border text-xs">
              {loading ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                    Loading daily expenditures...
                  </td>
                </tr>
              ) : displayedExpenditures.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-kilifi-chocolate-soft">
                    No expenditure records found.
                  </td>
                </tr>
              ) : (
                displayedExpenditures.map((e) => (
                  <tr key={e.id} className="hover:bg-kilifi-cream-warm/40">
                    <td className="px-4 py-3">
                      <div>{new Date(e.submitted_at).toLocaleString()}</div>
                      <div className="text-[11px] text-kilifi-chocolate-soft">
                        By: {e.submitted_by_name}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-semibold">{e.purchased_by_name}</td>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-kilifi-chocolate">{e.description}</div>
                      <div className="text-[11px] text-kilifi-chocolate-soft">
                        {e.category}
                        {e.receipt_reference ? ` • Ref: ${e.receipt_reference}` : ''}
                      </div>
                      {e.review_note && (
                        <div className="text-[11px] italic text-kilifi-chocolate-soft">
                          Note: {e.review_note}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {e.quantity} {e.unit_of_measure}
                    </td>
                    <td className="px-4 py-3">KSh {e.unit_cost.toLocaleString()}</td>
                    <td className="px-4 py-3 font-bold text-kilifi-chocolate">
                      KSh {e.total_cost.toLocaleString()}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-block rounded-full px-2.5 py-0.5 text-[10px] font-bold ${
                          e.status === 'APPROVED'
                            ? 'bg-emerald-100 text-emerald-800'
                            : e.status === 'REJECTED'
                            ? 'bg-red-100 text-red-700'
                            : 'bg-amber-100 text-amber-900'
                        }`}
                      >
                        {e.is_offline_pending ? 'PENDING SYNC (UNAPPROVED)' : e.status.replace('_', ' ')}
                      </span>
                      {e.reviewed_by_name && (
                        <div className="text-[10px] text-kilifi-chocolate-soft mt-0.5">
                          {e.reviewed_by_name} • {new Date(e.reviewed_at).toLocaleDateString()}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap space-x-1.5">
                      {isAdmin && isOnline && !e.is_offline_pending && e.status === 'PENDING_APPROVAL' ? (
                        <>
                          <button
                            onClick={() => handleReview(e.id, 'approve')}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                          >
                            <CheckCircle2 className="h-3 w-3" /> Approve
                          </button>
                          <button
                            onClick={() => handleReview(e.id, 'reject')}
                            className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-2.5 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50"
                          >
                            <XCircle className="h-3 w-3" /> Reject
                          </button>
                        </>
                      ) : (
                        <span className="text-[11px] text-kilifi-chocolate-soft">—</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Capture Expense Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <div className="flex items-center gap-2">
              <Receipt className="h-5 w-5 text-kilifi-pink" />
              <h3 className="font-bold text-lg text-kilifi-chocolate">Record Daily Expenditure</h3>
            </div>
            <p className="text-xs text-kilifi-chocolate-soft">
              Date and time are recorded automatically by the server. Initial status: <strong>PENDING APPROVAL</strong>.
            </p>
            {modalError && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {modalError}
              </div>
            )}
            <div className="space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">Person Who Purchased</label>
                  <input
                    type="text"
                    value={purchasedByName}
                    onChange={(e) => setPurchasedByName(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">Category</label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  >
                    {CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Item / Expense Description</label>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="e.g. KPLC Electricity Tokens / 100 Khaki Bags"
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">Quantity</label>
                  <input
                    type="number"
                    min="0.1"
                    step="0.5"
                    value={quantity}
                    onChange={(e) => setQuantity(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">Unit</label>
                  <input
                    type="text"
                    value={unitOfMeasure}
                    onChange={(e) => setUnitOfMeasure(e.target.value)}
                    placeholder="pcs / pkt / kg"
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">Cost / Unit (KSh)</label>
                  <input
                    type="number"
                    min="0"
                    value={unitCost}
                    onChange={(e) => setUnitCost(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
              </div>
              <div className="rounded-xl bg-kilifi-cream-warm p-3 text-xs flex justify-between items-center">
                <span>Calculated Total Cost:</span>
                <strong className="text-base text-kilifi-pink">KSh {liveTotal.toLocaleString()}</strong>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">Receipt Ref (Optional)</label>
                  <input
                    type="text"
                    value={receiptReference}
                    onChange={(e) => setReceiptReference(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">Notes (Optional)</label>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                  />
                </div>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setShowModal(false)}
                disabled={submitting}
                className="px-4 py-2 text-sm disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={handleSubmitExpense}
                disabled={submitting}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark disabled:opacity-50"
              >
                {submitting ? 'Submitting...' : 'Submit Expense'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
