import { AlertTriangle, CheckCircle2, CloudOff, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { getSyncLogs } from '../db/indexedDb';

export function SyncCentreModal({ onClose }: { onClose: () => void }) {
  const { authMode, offlineExpiresAt, user } = useAuth();
  const {
    isOnline,
    syncState,
    syncing,
    pendingSales,
    pendingPurchases,
    pendingExpenditures,
    totalPendingCount,
    failedCount,
    lastSuccessfulSyncAt,
    hybridStatus,
    triggerHybridSync,
    syncNow,
    retryItem,
    discardFailedItem,
    approveOfflineSaleDiscount,
  } = useSync();
  const [logs, setLogs] = useState<any[]>([]);
  const [approvingTxId, setApprovingTxId] = useState<string | null>(null);
  const [supUsername, setSupUsername] = useState('');
  const [supPassword, setSupPassword] = useState('');
  const [supError, setSupError] = useState('');
  const [supSubmitting, setSupSubmitting] = useState(false);

  useEffect(() => {
    getSyncLogs().then(setLogs);
  }, [pendingSales.length, pendingPurchases.length, pendingExpenditures.length, syncing]);

  const canDiscard = user?.role === 'ADMIN' || user?.role === 'MANAGER';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="font-display text-xl font-bold text-kilifi-chocolate">
              Synchronisation & Offline Centre
            </h3>
            <p className="text-xs text-kilifi-chocolate-soft">
              Status: <strong>{syncState}</strong> • Auth: <strong>{authMode}</strong>
              {offlineExpiresAt ? ` (Offline session valid until ${new Date(offlineExpiresAt).toLocaleString()})` : ''}
            </p>
          </div>
          <button onClick={onClose} className="rounded-lg p-1 text-kilifi-chocolate-soft hover:bg-kilifi-cream">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="grid grid-cols-3 gap-3 text-xs">
          <div className="rounded-2xl border border-kilifi-cream-border bg-kilifi-cream/50 p-3">
            <div className="text-kilifi-chocolate-soft">Pending Queue</div>
            <div className="text-lg font-bold text-kilifi-chocolate">{totalPendingCount}</div>
          </div>
          <div className="rounded-2xl border border-kilifi-cream-border bg-kilifi-cream/50 p-3">
            <div className="text-kilifi-chocolate-soft">Failed / Retrying</div>
            <div className={`text-lg font-bold ${failedCount > 0 ? 'text-red-700' : 'text-emerald-700'}`}>
              {failedCount}
            </div>
          </div>
          <div className="rounded-2xl border border-kilifi-cream-border bg-kilifi-cream/50 p-3">
            <div className="text-kilifi-chocolate-soft">Last Successful Sync</div>
            <div className="text-xs font-semibold text-kilifi-chocolate mt-1">
              {lastSuccessfulSyncAt ? new Date(lastSuccessfulSyncAt).toLocaleString() : 'Not yet synced'}
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-kilifi-cream-border bg-amber-50/50 p-3 text-xs text-kilifi-chocolate space-y-1">
          <div className="font-bold">Offline vs Online Capabilities</div>
          <div>
            <strong>Available Offline:</strong> Cash sales, split bills, held/open orders, in-house consumption,
            stock purchases, daily expenditures (saved unapproved), cached reports, and Excel (.xlsx) exports.
          </div>
          <div>
            <strong>Requires Internet:</strong> Syncing queued records, reviewing historical unmatched M-Pesa
            records, verifying M-Pesa receipts, Admin expenditure approvals, user/role/password changes, and payment settings updates.
          </div>
        </div>

        {hybridStatus?.hybridMode && (
          <div className="rounded-2xl border border-sky-200 bg-sky-50/60 p-3 text-xs text-kilifi-chocolate space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-sky-900">
                Hybrid Desktop Node {hybridStatus.deviceName ? `(${hybridStatus.deviceName})` : ''}
              </span>
              <span className="rounded-full bg-white px-2 py-0.5 text-[11px] font-semibold border border-sky-200">
                {hybridStatus.revoked
                  ? 'REVOKED'
                  : hybridStatus.enrolled
                  ? 'ENROLLED'
                  : 'NOT ENROLLED'}
              </span>
            </div>
            <div>
              Terminal: <strong>{hybridStatus.terminalCode || 'N/A'}</strong> • Engine:{' '}
              <strong>{hybridStatus.dbEngine}</strong> • Outbox Pending:{' '}
              <strong>{hybridStatus.outbox?.pending ?? 0}</strong> • Conflicts:{' '}
              <strong>{hybridStatus.outbox?.conflict ?? 0}</strong>
            </div>
            {hybridStatus.lastError && (
              <div className="text-red-700 font-medium">Last Sync Error: {hybridStatus.lastError}</div>
            )}
          </div>
        )}

        <div className="flex items-center justify-between">
          <h4 className="font-bold text-sm text-kilifi-chocolate">Queued Records ({totalPendingCount})</h4>
          <button
            onClick={() => {
              syncNow(true);
              if (hybridStatus?.hybridMode && hybridStatus.enrolled && !hybridStatus.revoked) {
                triggerHybridSync().catch(() => {});
              }
            }}
            disabled={
              !isOnline ||
              syncing ||
              (totalPendingCount === 0 && !(hybridStatus?.hybridMode && hybridStatus.enrolled))
            }
            className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-3 py-1.5 text-xs font-semibold text-white hover:bg-kilifi-pink-dark disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? 'Synchronising...' : 'Sync All Now'}
          </button>
        </div>

        {totalPendingCount === 0 ? (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50/50 p-4 text-xs text-emerald-800 flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" /> All local records are synchronised with the server.
          </div>
        ) : (
          <div className="space-y-2 max-h-60 overflow-y-auto">
            {pendingSales.map((s) => (
              <div key={s.clientTxId} className="rounded-xl border border-kilifi-cream-border p-3 text-xs space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-bold">
                      Sale {s.receiptNumber} • KSh {s.totalAmount.toLocaleString()} ({s.paymentMethod})
                      {s.cashierName ? ` • ${s.cashierName}` : ''}
                    </div>
                    <div className="text-[11px] text-kilifi-chocolate-soft">
                      {new Date(s.soldAt).toLocaleString()} • Status: {s.syncStatus}
                      {s.lastError ? ` — ${s.lastError}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    {s.syncStatus === 'NEEDS_DISCOUNT_APPROVAL' && (
                      <button
                        onClick={() => {
                          setApprovingTxId(s.clientTxId);
                          setSupUsername('');
                          setSupPassword('');
                          setSupError('');
                        }}
                        disabled={!isOnline || syncing}
                        className="rounded-lg bg-kilifi-pink px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-kilifi-pink-dark disabled:opacity-40"
                      >
                        Approve &amp; Sync
                      </button>
                    )}
                    <button
                      onClick={() => retryItem('SALE', s.clientTxId)}
                      disabled={!isOnline || syncing}
                      className="rounded-lg border border-kilifi-cream-border px-2 py-1 text-[11px] font-semibold hover:bg-kilifi-cream disabled:opacity-40"
                    >
                      Retry
                    </button>
                    {canDiscard && s.syncStatus === 'ERROR' && (
                      <button
                        onClick={() => discardFailedItem('SALE', s.clientTxId)}
                        className="rounded-lg border border-red-200 px-2 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
                {approvingTxId === s.clientTxId && (
                  <div className="rounded-xl border border-kilifi-pink/30 bg-kilifi-cream/40 p-2.5 space-y-2">
                    <div className="font-semibold text-[11px] text-kilifi-chocolate">
                      Supervisor Approval for KSh {s.discountAmount.toLocaleString()} Discount
                    </div>
                    {supError && <div className="text-[11px] text-red-700">{supError}</div>}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="text"
                        placeholder="Manager / Admin username"
                        value={supUsername}
                        onChange={(e) => setSupUsername(e.target.value)}
                        className="rounded-lg border border-kilifi-cream-border bg-white px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="password"
                        placeholder="Password"
                        value={supPassword}
                        onChange={(e) => setSupPassword(e.target.value)}
                        className="rounded-lg border border-kilifi-cream-border bg-white px-2.5 py-1.5 text-xs"
                      />
                    </div>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setApprovingTxId(null)}
                        className="px-2 py-1 text-[11px] text-kilifi-chocolate-soft"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={supSubmitting || !supUsername.trim() || !supPassword}
                        onClick={async () => {
                          setSupError('');
                          setSupSubmitting(true);
                          try {
                            await approveOfflineSaleDiscount(s.clientTxId, supUsername.trim(), supPassword);
                            setApprovingTxId(null);
                          } catch (err: any) {
                            setSupError(err?.message || 'Approval failed');
                          } finally {
                            setSupSubmitting(false);
                          }
                        }}
                        className="rounded-lg bg-kilifi-pink px-3 py-1 text-[11px] font-semibold text-white hover:bg-kilifi-pink-dark disabled:opacity-50"
                      >
                        {supSubmitting ? 'Approving...' : 'Confirm & Sync'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
            {pendingPurchases.map((p) => (
              <div key={p.clientPurchaseId} className="rounded-xl border border-kilifi-cream-border p-3 text-xs flex items-center justify-between gap-2">
                <div>
                  <div className="font-bold">
                    Purchase: {p.productName} ({p.packetsPurchased} {p.purchaseUnit}) • KSh {p.totalCost.toLocaleString()}
                  </div>
                  <div className="text-[11px] text-kilifi-chocolate-soft">
                    Status: {p.syncStatus} {p.lastError ? `— ${p.lastError}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => retryItem('PURCHASE', p.clientPurchaseId)}
                    disabled={!isOnline || syncing}
                    className="rounded-lg border border-kilifi-cream-border px-2 py-1 text-[11px] font-semibold hover:bg-kilifi-cream disabled:opacity-40"
                  >
                    Retry
                  </button>
                  {canDiscard && p.syncStatus === 'ERROR' && (
                    <button
                      onClick={() => discardFailedItem('PURCHASE', p.clientPurchaseId)}
                      className="rounded-lg border border-red-200 px-2 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
            ))}
            {pendingExpenditures.map((e) => (
              <div key={e.clientExpenseId} className="rounded-xl border border-kilifi-cream-border p-3 text-xs flex items-center justify-between gap-2">
                <div>
                  <div className="font-bold">
                    Expenditure: {e.description} • KSh {e.totalCost.toLocaleString()} (Unapproved)
                  </div>
                  <div className="text-[11px] text-kilifi-chocolate-soft">
                    Status: {e.syncStatus} {e.lastError ? `— ${e.lastError}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => retryItem('EXPENDITURE', e.clientExpenseId)}
                    disabled={!isOnline || syncing}
                    className="rounded-lg border border-kilifi-cream-border px-2 py-1 text-[11px] font-semibold hover:bg-kilifi-cream disabled:opacity-40"
                  >
                    Retry
                  </button>
                  {canDiscard && e.syncStatus === 'ERROR' && (
                    <button
                      onClick={() => discardFailedItem('EXPENDITURE', e.clientExpenseId)}
                      className="rounded-lg border border-red-200 px-2 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        <div>
          <h4 className="font-bold text-sm text-kilifi-chocolate mb-2">Recent Sync History</h4>
          <div className="max-h-40 overflow-y-auto space-y-1 text-xs">
            {logs.length === 0 ? (
              <div className="text-kilifi-chocolate-soft">No sync events recorded yet.</div>
            ) : (
              logs.map((l, idx) => (
                <div key={l.id ?? idx} className="flex items-center gap-2 border-b border-kilifi-cream-border/50 py-1">
                  {l.status === 'ERROR' ? (
                    <CloudOff className="h-3.5 w-3.5 text-red-600 shrink-0" />
                  ) : l.status === 'CONFLICT' ? (
                    <AlertTriangle className="h-3.5 w-3.5 text-amber-600 shrink-0" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
                  )}
                  <span className="text-[11px] text-kilifi-chocolate-soft shrink-0">
                    {new Date(l.timestamp).toLocaleTimeString()}
                  </span>
                  <span className="truncate">{l.message}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
