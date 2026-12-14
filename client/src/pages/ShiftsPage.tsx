import { useEffect, useState } from 'react';
import { CheckCircle2, Clock, Lock, XCircle } from 'lucide-react';
import { apiRequest, getTerminalId } from '../api/client';
import { useAuth } from '../context/AuthContext';

export function ShiftsPage() {
  const { user } = useAuth();
  const [currentShift, setCurrentShift] = useState<any | null>(null);
  const [shifts, setShifts] = useState<any[]>([]);
  const [openingFloat, setOpeningFloat] = useState('0');
  const [actualCash, setActualCash] = useState('');
  const [closingNotes, setClosingNotes] = useState('');

  const [movType, setMovType] = useState<'PAYOUT' | 'WITHDRAWAL' | 'FLOAT_TOPUP'>('PAYOUT');
  const [movAmount, setMovAmount] = useState('');
  const [movReason, setMovReason] = useState('');
  const [error, setError] = useState('');

  const [reviewShift, setReviewShift] = useState<any | null>(null);
  const [reviewAction, setReviewAction] = useState<'APPROVE' | 'REJECT'>('APPROVE');
  const [reviewNotes, setReviewNotes] = useState('');
  const [reviewError, setReviewError] = useState('');
  const [reviewSubmitting, setReviewSubmitting] = useState(false);

  const isAdmin = user?.role === 'ADMIN';
  const canReconcile = user?.role === 'ADMIN' || (user?.role === 'MANAGER' && user?.can_manage_shifts);

  const loadShifts = async () => {
    try {
      const [curRes, listRes] = await Promise.all([
        apiRequest<{ shift: any | null }>('/shifts/current'),
        apiRequest<{ shifts: any[] }>('/shifts'),
      ]);
      setCurrentShift(curRes.shift);
      setShifts(listRes.shifts);
    } catch (err: any) {
      setError(err?.message || 'Failed to load shifts');
    }
  };

  useEffect(() => {
    loadShifts();
  }, []);

  const handleOpenShift = async () => {
    setError('');
    try {
      await apiRequest('/shifts/open', {
        method: 'POST',
        body: JSON.stringify({
          openingFloat: Number(openingFloat || 0),
          terminalId: getTerminalId(),
        }),
      });
      await loadShifts();
    } catch (err: any) {
      setError(err?.message || 'Failed to open shift');
    }
  };

  const handleCashMovement = async () => {
    if (!currentShift) return;
    setError('');
    try {
      await apiRequest(`/shifts/${currentShift.id}/cash-movement`, {
        method: 'POST',
        body: JSON.stringify({
          type: movType,
          amount: Number(movAmount),
          reason: movReason,
        }),
      });
      setMovAmount('');
      setMovReason('');
      await loadShifts();
    } catch (err: any) {
      setError(err?.message || 'Failed to record cash movement');
    }
  };

  const handleCloseShift = async () => {
    if (!currentShift) return;
    setError('');
    try {
      await apiRequest(`/shifts/${currentShift.id}/close`, {
        method: 'POST',
        body: JSON.stringify({
          actualClosingCash: Number(actualCash || 0),
          closingNotes,
        }),
      });
      setActualCash('');
      setClosingNotes('');
      await loadShifts();
    } catch (err: any) {
      setError(err?.message || 'Failed to close shift');
    }
  };

  const handleReconcile = async (id: string) => {
    setError('');
    try {
      await apiRequest(`/shifts/${id}/reconcile`, {
        method: 'POST',
        body: JSON.stringify({ notes: 'Reconciled by supervisor' }),
      });
      await loadShifts();
    } catch (err: any) {
      setError(err?.message || 'Failed to reconcile shift');
    }
  };

  const openReviewModal = (shift: any, action: 'APPROVE' | 'REJECT') => {
    setReviewShift(shift);
    setReviewAction(action);
    setReviewNotes('');
    setReviewError('');
  };

  const handleSubmitReview = async () => {
    if (!reviewShift || reviewSubmitting) return;
    const trimmed = reviewNotes.trim();
    const variance = Number(reviewShift.cash_variance ?? 0);
    const needsExplanation = reviewAction === 'REJECT' || Math.abs(variance) > 0.009;
    if (needsExplanation && trimmed.length < 3) {
      setReviewError(
        reviewAction === 'REJECT'
          ? 'Please enter a rejection explanation (at least 3 characters).'
          : 'An explanation (at least 3 characters) is required when approving a shortage or overage.'
      );
      return;
    }

    setReviewSubmitting(true);
    setReviewError('');
    try {
      const endpoint = reviewAction === 'APPROVE' ? `/shifts/${reviewShift.id}/approve` : `/shifts/${reviewShift.id}/reject`;
      const body = reviewAction === 'APPROVE' ? { explanation: trimmed } : { reason: trimmed };
      await apiRequest(endpoint, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setReviewShift(null);
      setReviewNotes('');
      await loadShifts();
    } catch (err: any) {
      setReviewError(err?.message || 'Failed to submit shift verification');
    } finally {
      setReviewSubmitting(false);
    }
  };

  const pendingShifts = shifts.filter(
    (sh) => sh.status === 'PENDING_ADMIN_APPROVAL' || sh.status === 'CLOSED'
  );

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-2xl font-bold text-kilifi-chocolate">
          Cashier Shift Management
        </h2>
        <p className="text-xs text-kilifi-chocolate-soft">
          Track opening cash float, cash sales, payouts, expected vs actual cash, and reconciliation
        </p>
      </div>

      {error && (
        <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-2.5 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* Current Shift Panel */}
      {!currentShift ? (
        <div className="rounded-2xl border border-kilifi-cream-border bg-white p-6 shadow-sm max-w-md space-y-4">
          <div className="flex items-center gap-2 font-bold text-kilifi-chocolate">
            <Clock className="h-5 w-5 text-kilifi-pink" /> Open Your Shift
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1">Opening Cash Float (KSh)</label>
            <input
              type="number"
              min={0}
              value={openingFloat}
              onChange={(e) => setOpeningFloat(e.target.value)}
              className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
            />
          </div>
          <button
            onClick={handleOpenShift}
            className="w-full rounded-xl bg-kilifi-pink py-2.5 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
          >
            Start Shift
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="rounded-2xl border border-kilifi-cream-border bg-white p-6 shadow-sm space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-lg text-emerald-700">Active Open Shift</h3>
              <span className="text-xs text-kilifi-chocolate-soft">
                Opened {new Date(currentShift.opened_at).toLocaleString()}
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
              <div className="rounded-xl bg-kilifi-cream-warm p-3">
                <div className="text-kilifi-chocolate-soft">Opening Float</div>
                <div className="font-bold text-sm">
                  KSh {currentShift.opening_float.toLocaleString()}
                </div>
              </div>
              <div className="rounded-xl bg-kilifi-cream-warm p-3">
                <div className="text-kilifi-chocolate-soft">Cash Sales / Refunds</div>
                <div className="font-bold text-sm">
                  KSh {currentShift.cash_sales.toLocaleString()}
                  {Number(currentShift.cash_refunds || 0) > 0 && (
                    <span className="text-red-700"> (-{Number(currentShift.cash_refunds).toLocaleString()})</span>
                  )}
                </div>
              </div>
              <div className="rounded-xl bg-kilifi-cream-warm p-3">
                <div className="text-kilifi-chocolate-soft">M-Pesa / Other</div>
                <div className="font-bold text-sm">
                  KSh {currentShift.other_payments_total.toLocaleString()}
                </div>
              </div>
              <div className="rounded-xl bg-kilifi-cream-warm p-3">
                <div className="text-kilifi-chocolate-soft">Payouts / Withdrawals</div>
                <div className="font-bold text-sm text-red-700">
                  - KSh {(currentShift.payouts + currentShift.withdrawals).toLocaleString()}
                </div>
              </div>
              <div className="rounded-xl bg-kilifi-pink-light p-3 col-span-2">
                <div className="text-kilifi-pink font-semibold">Expected Closing Cash</div>
                <div className="font-bold text-lg text-kilifi-pink">
                  KSh {currentShift.expected_closing_cash.toLocaleString()}
                </div>
              </div>
            </div>

            <div className="border-t border-kilifi-cream-border pt-4 space-y-2 text-sm">
              <div className="font-semibold text-xs uppercase text-kilifi-chocolate-soft">
                Record Payout / Withdrawal
              </div>
              <div className="flex gap-2">
                <select
                  value={movType}
                  onChange={(e) => setMovType(e.target.value as any)}
                  className="rounded-xl border border-kilifi-cream-border px-2.5 py-2 text-xs"
                >
                  <option value="PAYOUT">Payout</option>
                  <option value="WITHDRAWAL">Withdrawal</option>
                  <option value="FLOAT_TOPUP">Float Top-up</option>
                </select>
                <input
                  type="number"
                  value={movAmount}
                  onChange={(e) => setMovAmount(e.target.value)}
                  placeholder="Amount"
                  className="w-28 rounded-xl border border-kilifi-cream-border px-2.5 py-2 text-xs"
                />
                <input
                  value={movReason}
                  onChange={(e) => setMovReason(e.target.value)}
                  placeholder="Reason"
                  className="flex-1 rounded-xl border border-kilifi-cream-border px-2.5 py-2 text-xs"
                />
                <button
                  onClick={handleCashMovement}
                  className="rounded-xl bg-kilifi-chocolate px-3 py-2 text-xs font-semibold text-white"
                >
                  Add
                </button>
              </div>
            </div>
          </div>

          <div className="rounded-2xl border border-kilifi-cream-border bg-white p-6 shadow-sm space-y-4">
            <div className="flex items-center gap-2 font-bold text-kilifi-chocolate">
              <Lock className="h-4 w-4 text-kilifi-pink" /> Close Shift
            </div>
            <div className="space-y-3 text-sm">
              <div>
                <label className="block text-xs font-semibold mb-1">
                  Actual Counted Closing Cash (KSh)
                </label>
                <input
                  type="number"
                  min={0}
                  value={actualCash}
                  onChange={(e) => setActualCash(e.target.value)}
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Closing Notes</label>
                <input
                  value={closingNotes}
                  onChange={(e) => setClosingNotes(e.target.value)}
                  placeholder="Optional variance explanation"
                  className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
                />
              </div>
              <button
                onClick={handleCloseShift}
                className="w-full rounded-xl bg-kilifi-pink py-2.5 text-sm font-semibold text-white hover:bg-kilifi-pink-dark"
              >
                Submit Shift for Admin Approval
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Admin Verification Queue */}
      {isAdmin && pendingShifts.length > 0 && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50/50 p-5 shadow-sm space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="font-bold text-base text-kilifi-chocolate">
                Shifts Awaiting Admin Approval ({pendingShifts.length})
              </h3>
              <p className="text-xs text-kilifi-chocolate-soft">
                Review expected physical cash vs declared cash before approving or returning for review.
              </p>
            </div>
          </div>
          <div className="overflow-x-auto rounded-xl border border-amber-200 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-amber-200 bg-amber-50 uppercase text-kilifi-chocolate-soft">
                <tr>
                  <th className="px-3 py-2.5">Cashier & Terminal</th>
                  <th className="px-3 py-2.5">Opened / Closed</th>
                  <th className="px-3 py-2.5">Float</th>
                  <th className="px-3 py-2.5">Cash Sales / Refunds</th>
                  <th className="px-3 py-2.5">Cash Movements</th>
                  <th className="px-3 py-2.5">Expected</th>
                  <th className="px-3 py-2.5">Declared</th>
                  <th className="px-3 py-2.5">Difference</th>
                  <th className="px-3 py-2.5">Status</th>
                  <th className="px-3 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-kilifi-cream-border">
                {pendingShifts.map((sh) => {
                  const variance = Number(sh.cash_variance ?? 0);
                  return (
                    <tr key={sh.id} className="hover:bg-kilifi-cream-warm/40">
                      <td className="px-3 py-2.5">
                        <div className="font-semibold">{sh.cashier_name}</div>
                        <div className="text-kilifi-chocolate-soft">{sh.terminal_id}</div>
                      </td>
                      <td className="px-3 py-2.5">
                        <div>{new Date(sh.opened_at).toLocaleString()}</div>
                        {sh.closed_at && (
                          <div className="text-kilifi-chocolate-soft">
                            → {new Date(sh.closed_at).toLocaleString()}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">KSh {sh.opening_float.toLocaleString()}</td>
                      <td className="px-3 py-2.5">
                        <div>+KSh {Number(sh.cash_sales || 0).toLocaleString()}</div>
                        {Number(sh.cash_refunds || 0) > 0 && (
                          <div className="text-red-700">-KSh {Number(sh.cash_refunds).toLocaleString()}</div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        KSh {Number(sh.cash_movements_net ?? (sh.float_topups - sh.payouts - sh.withdrawals)).toLocaleString()}
                      </td>
                      <td className="px-3 py-2.5 font-semibold">
                        KSh {sh.expected_closing_cash.toLocaleString()}
                      </td>
                      <td className="px-3 py-2.5 font-semibold">
                        {sh.actual_closing_cash !== null
                          ? `KSh ${sh.actual_closing_cash.toLocaleString()}`
                          : '—'}
                      </td>
                      <td
                        className={`px-3 py-2.5 font-bold ${
                          Math.abs(variance) < 0.01 ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {variance === 0
                          ? 'Balanced (0)'
                          : `${variance > 0 ? '+' : ''}KSh ${variance.toLocaleString()}`}
                      </td>
                      <td className="px-3 py-2.5">
                        <span className="rounded-full bg-amber-100 px-2 py-0.5 font-semibold text-amber-800">
                          {sh.status}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        <div className="inline-flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => openReviewModal(sh, 'APPROVE')}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 font-semibold text-white hover:bg-emerald-700"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" /> Approve
                          </button>
                          <button
                            type="button"
                            onClick={() => openReviewModal(sh, 'REJECT')}
                            className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 py-1 font-semibold text-red-700 hover:bg-red-50"
                          >
                            <XCircle className="h-3.5 w-3.5" /> Reject
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Shift History */}
      <div className="rounded-2xl border border-kilifi-cream-border bg-white shadow-sm overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-kilifi-cream-border bg-kilifi-cream-warm text-xs uppercase text-kilifi-chocolate-soft">
            <tr>
              <th className="px-4 py-3">Cashier & Terminal</th>
              <th className="px-4 py-3">Opened / Closed</th>
              <th className="px-4 py-3">Float</th>
              <th className="px-4 py-3">Expected Cash</th>
              <th className="px-4 py-3">Actual Cash</th>
              <th className="px-4 py-3">Variance</th>
              <th className="px-4 py-3">Status</th>
              {canReconcile && <th className="px-4 py-3 text-right">Action</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-kilifi-cream-border text-xs">
            {shifts.map((sh) => (
              <tr key={sh.id} className="hover:bg-kilifi-cream-warm/40">
                <td className="px-4 py-3">
                  <div className="font-semibold">{sh.cashier_name}</div>
                  <div className="text-kilifi-chocolate-soft">{sh.terminal_id}</div>
                </td>
                <td className="px-4 py-3">
                  <div>{new Date(sh.opened_at).toLocaleString()}</div>
                  {sh.closed_at && (
                    <div className="text-kilifi-chocolate-soft">
                      → {new Date(sh.closed_at).toLocaleString()}
                    </div>
                  )}
                </td>
                <td className="px-4 py-3">KSh {sh.opening_float.toLocaleString()}</td>
                <td className="px-4 py-3 font-semibold">
                  KSh {sh.expected_closing_cash.toLocaleString()}
                </td>
                <td className="px-4 py-3">
                  {sh.actual_closing_cash !== null
                    ? `KSh ${sh.actual_closing_cash.toLocaleString()}`
                    : '—'}
                </td>
                <td
                  className={`px-4 py-3 font-bold ${
                    sh.cash_variance === null
                      ? ''
                      : sh.cash_variance === 0
                      ? 'text-emerald-700'
                      : 'text-red-700'
                  }`}
                >
                  {sh.cash_variance !== null ? `KSh ${sh.cash_variance.toLocaleString()}` : '—'}
                </td>
                <td className="px-4 py-3">
                  <span
                    className={`rounded-full px-2.5 py-0.5 font-semibold ${
                      sh.status === 'RECONCILED'
                        ? 'bg-emerald-100 text-emerald-800'
                        : sh.status === 'REJECTED'
                        ? 'bg-red-100 text-red-800'
                        : sh.status === 'PENDING_ADMIN_APPROVAL'
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-kilifi-pink-light text-kilifi-pink'
                    }`}
                  >
                    {sh.status}
                  </span>
                  {(sh.approved_by_name || sh.rejected_by_name) && (
                    <div className="text-[11px] text-kilifi-chocolate-soft mt-1">
                      {sh.status === 'REJECTED'
                        ? `Rejected by ${sh.rejected_by_name}: ${sh.rejection_reason || ''}`
                        : `Approved by ${sh.approved_by_name || sh.reconciled_by_name}${
                            sh.approval_notes ? `: ${sh.approval_notes}` : ''
                          }`}
                    </div>
                  )}
                </td>
                {canReconcile && (
                  <td className="px-4 py-3 text-right">
                    {(sh.status === 'CLOSED' || sh.status === 'PENDING_ADMIN_APPROVAL') &&
                      (isAdmin ? (
                        <div className="inline-flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => openReviewModal(sh, 'APPROVE')}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 font-semibold text-white hover:bg-emerald-700"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" /> Approve
                          </button>
                          <button
                            type="button"
                            onClick={() => openReviewModal(sh, 'REJECT')}
                            className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 py-1 font-semibold text-red-700 hover:bg-red-50"
                          >
                            <XCircle className="h-3.5 w-3.5" /> Reject
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => handleReconcile(sh.id)}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 font-semibold text-white hover:bg-emerald-700"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" /> Reconcile
                        </button>
                      ))}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {reviewShift && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => !reviewSubmitting && setReviewShift(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-kilifi-cream-border bg-white p-5 shadow-xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="font-bold text-base text-kilifi-chocolate">
              {reviewAction === 'APPROVE' ? 'Approve Shift Closure' : 'Reject Shift & Return for Review'}
            </h3>
            <div className="rounded-xl bg-kilifi-cream-warm p-3 text-xs space-y-1">
              <div className="flex justify-between">
                <span>Cashier / Terminal:</span>
                <span className="font-semibold">{reviewShift.cashier_name} ({reviewShift.terminal_id})</span>
              </div>
              <div className="flex justify-between">
                <span>Expected Cash:</span>
                <span className="font-semibold">KSh {reviewShift.expected_closing_cash.toLocaleString()}</span>
              </div>
              <div className="flex justify-between">
                <span>Declared Cash:</span>
                <span className="font-semibold">
                  KSh {Number(reviewShift.actual_closing_cash ?? 0).toLocaleString()}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Variance:</span>
                <span
                  className={`font-bold ${
                    Math.abs(Number(reviewShift.cash_variance ?? 0)) < 0.01
                      ? 'text-emerald-700'
                      : 'text-red-700'
                  }`}
                >
                  KSh {Number(reviewShift.cash_variance ?? 0).toLocaleString()}
                </span>
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-kilifi-chocolate mb-1">
                {reviewAction === 'REJECT'
                  ? 'Rejection Reason (required)'
                  : Math.abs(Number(reviewShift.cash_variance ?? 0)) > 0.009
                  ? 'Shortage / Overage Explanation (required)'
                  : 'Approval Notes (optional)'}
              </label>
              <textarea
                rows={3}
                value={reviewNotes}
                onChange={(e) => setReviewNotes(e.target.value)}
                placeholder={
                  reviewAction === 'REJECT'
                    ? 'Explain why this shift is returned for review'
                    : 'Enter explanation or notes'
                }
                className="w-full rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-3 py-2 text-sm focus:border-kilifi-pink focus:outline-none"
                disabled={reviewSubmitting}
              />
            </div>
            {reviewError && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {reviewError}
              </div>
            )}
            <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setReviewShift(null)}
                disabled={reviewSubmitting}
                className="rounded-xl border border-kilifi-cream-border px-4 py-2 text-sm font-medium text-kilifi-chocolate-soft hover:bg-kilifi-cream-warm"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSubmitReview}
                disabled={reviewSubmitting}
                className={`rounded-xl px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 ${
                  reviewAction === 'APPROVE'
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-red-600 hover:bg-red-700'
                }`}
              >
                {reviewSubmitting
                  ? 'Submitting...'
                  : reviewAction === 'APPROVE'
                  ? 'Confirm Approval'
                  : 'Confirm Rejection'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
