import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  Info,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { apiRequest } from '../api/client';
import { useSync } from '../context/SyncContext';
import {
  buildRendererSafetyState,
  DesktopUpdateState,
  getDesktopUpdaterBridge,
} from '../utils/desktopUpdater';

export function DesktopUpdateCard() {
  const bridge = getDesktopUpdaterBridge();
  const { totalPendingCount, syncing, hybridStatus } = useSync();
  const [updateState, setUpdateState] = useState<DesktopUpdateState | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    if (!bridge) return;
    let mounted = true;
    bridge
      .getUpdateState()
      .then((st) => {
        if (mounted) setUpdateState(st);
      })
      .catch(() => {});
    const unsubscribe = bridge.onUpdateStatus((next) => {
      if (mounted) setUpdateState(next);
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [bridge]);

  const handleCheck = async () => {
    if (!bridge || busy) return;
    setBusy(true);
    setLocalError('');
    try {
      const next = await bridge.checkForUpdates({ manual: true });
      setUpdateState(next);
    } catch (err: any) {
      setLocalError(err?.message || 'Unable to check for updates.');
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async () => {
    if (!bridge || busy) return;
    setBusy(true);
    setLocalError('');
    try {
      const next = await bridge.downloadUpdate();
      setUpdateState(next);
    } catch (err: any) {
      setLocalError(err?.message || 'Unable to download update.');
    } finally {
      setBusy(false);
    }
  };

  const handlePostpone = async () => {
    if (!bridge || busy) return;
    try {
      const next = await bridge.postponeUpdate();
      setUpdateState(next);
    } catch {
      // ignore
    }
  };

  const handleInstall = async () => {
    if (!bridge || busy) return;
    setBusy(true);
    setLocalError('');
    try {
      let hasActiveShift = false;
      try {
        const shiftRes = await apiRequest<{ shift: any | null }>('/shifts/current');
        hasActiveShift = Boolean(shiftRes?.shift);
      } catch {
        // Local backend safety check in main.cjs also enforces shift & outbox safety
      }
      const safetyState = buildRendererSafetyState({
        hasActiveShift,
        indexedDbPendingCount: totalPendingCount,
        isSyncing: syncing,
      });
      const result = await bridge.installUpdate(safetyState);
      setUpdateState(result.state);
    } catch (err: any) {
      setLocalError(err?.message || 'Unable to start update installation.');
    } finally {
      setBusy(false);
    }
  };

  const displayVersion = updateState?.currentVersion || hybridStatus?.appVersion || '1.0.0';

  return (
    <div className="rounded-3xl border border-kilifi-cream-border bg-white p-6 shadow-sm space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="rounded-xl bg-kilifi-cream-warm p-2 text-kilifi-pink border border-kilifi-cream-border">
            <Info className="h-5 w-5" />
          </div>
          <div>
            <h2 className="font-display text-lg font-bold text-kilifi-chocolate">
              Desktop Updates &amp; About
            </h2>
            <p className="text-xs text-kilifi-chocolate-soft">
              Installed Version: <strong>v{displayVersion}</strong> &bull; Channel:{' '}
              {updateState?.channel || 'GitHub Releases'}
            </p>
          </div>
        </div>

        {bridge && (
          <button
            type="button"
            disabled={busy || updateState?.status === 'checking' || updateState?.status === 'downloading'}
            onClick={handleCheck}
            className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-cream-border bg-kilifi-cream-warm px-3.5 py-2 text-xs font-semibold text-kilifi-chocolate hover:bg-kilifi-cream transition disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                updateState?.status === 'checking' ? 'animate-spin' : ''
              }`}
            />
            {updateState?.status === 'checking' ? 'Checking...' : 'Check for Updates'}
          </button>
        )}
      </div>

      {!bridge ? (
        <div className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream-warm p-3 text-xs text-kilifi-chocolate-soft">
          You are viewing the web interface. Automatic desktop updates are managed inside the installed Windows Desktop POS application.
        </div>
      ) : (
        <div className="space-y-3">
          {!updateState?.supported && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              {updateState?.errorMessage ||
                'Automatic updates are available only in the installed Windows application.'}
            </div>
          )}

          {updateState?.status === 'up-to-date' && (
            <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
              <span>
                Ice Cream Shop Kilifi POS is up to date (v{updateState.currentVersion}).
                {updateState.lastCheckedAt
                  ? ` Last checked ${new Date(updateState.lastCheckedAt).toLocaleString()}.`
                  : ''}
              </span>
            </div>
          )}

          {updateState?.status === 'available' && (
            <div className="rounded-2xl border border-kilifi-pink/30 bg-kilifi-pink-light/30 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-bold text-kilifi-chocolate">
                  Update Available: v{updateState.availableVersion}
                </div>
                {updateState.postponedVersion === updateState.availableVersion && (
                  <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                    Postponed
                  </span>
                )}
              </div>
              {updateState.releaseNotes && (
                <p className="text-xs text-kilifi-chocolate-soft">{updateState.releaseNotes}</p>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleDownload}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-4 py-2 text-xs font-bold text-white hover:bg-kilifi-pink-dark transition disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download &amp; Install
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handlePostpone}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-kilifi-cream-border bg-white px-4 py-2 text-xs font-semibold text-kilifi-chocolate hover:bg-kilifi-cream transition"
                >
                  <Clock className="h-3.5 w-3.5" />
                  Remind Me Later
                </button>
              </div>
            </div>
          )}

          {updateState?.status === 'downloading' && (
            <div className="rounded-2xl border border-kilifi-cream-border bg-kilifi-cream-warm p-4 space-y-2">
              <div className="flex items-center justify-between text-xs font-semibold text-kilifi-chocolate">
                <span>Downloading update v{updateState.availableVersion}...</span>
                <span>{Math.round(updateState.progress?.percent ?? 0)}%</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-white border border-kilifi-cream-border">
                <div
                  className="h-full bg-kilifi-pink transition-all"
                  style={{ width: `${Math.min(100, Math.max(0, updateState.progress?.percent ?? 0))}%` }}
                />
              </div>
            </div>
          )}

          {updateState?.status === 'downloaded' && (
            <div className="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 space-y-3">
              <div className="text-sm font-bold text-emerald-950">
                Update v{updateState.availableVersion} Downloaded &amp; Ready to Install
              </div>
              <p className="text-xs text-emerald-900">
                Your SQLite sales, staff accounts, and terminal enrollment are preserved during upgrade. Click Restart &amp; Install when ready, or postpone until after your shift.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleInstall}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-800 transition disabled:opacity-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Restart &amp; Install Update
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handlePostpone}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-white px-4 py-2 text-xs font-semibold text-emerald-950 hover:bg-emerald-100 transition"
                >
                  Remind Me Later
                </button>
              </div>
            </div>
          )}

          {updateState?.safetyBlockers && updateState.safetyBlockers.length > 0 && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950 space-y-1">
              <div className="flex items-center gap-1.5 font-bold">
                <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0" />
                <span>Update installation paused for financial safety:</span>
              </div>
              <ul className="list-disc pl-5 space-y-0.5">
                {updateState.safetyBlockers.map((b, i) => (
                  <li key={i}>{b}</li>
                ))}
              </ul>
            </div>
          )}

          {(localError || (updateState?.status === 'error' && updateState.errorMessage)) && (
            <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-900 flex items-center justify-between gap-2">
              <span>{localError || updateState?.errorMessage}</span>
              {updateState?.availableVersion && (
                <button
                  type="button"
                  onClick={handleDownload}
                  className="shrink-0 rounded-lg border border-red-300 bg-white px-2.5 py-1 font-semibold text-red-800 hover:bg-red-100"
                >
                  Retry
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
