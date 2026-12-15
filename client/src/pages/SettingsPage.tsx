import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  Mail,
  Monitor,
  Save,
  ShieldAlert,
  Smartphone,
  Trash2,
} from 'lucide-react';
import { apiRequest } from '../api/client';
import { DesktopUpdateCard } from '../components/DesktopUpdateCard';
import { HybridSettingsPanel } from '../components/HybridSettingsPanel';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { getSyncLogs } from '../db/indexedDb';
import {
  createSyncLogsLoader,
  resolveSyncLogStatusMessage,
  type SyncLogEntry,
} from '../utils/syncLogStatus';
import { resolveWindowsInstallerState } from '../utils/windowsInstaller';

type ClearCategory =
  | 'SALES'
  | 'PURCHASES'
  | 'EXPENDITURES'
  | 'IN_HOUSE'
  | 'SHIFTS'
  | 'OPEN_ORDERS'
  | 'ALL';

const CLEAR_OPTIONS: Array<{
  id: Exclude<ClearCategory, 'ALL'>;
  buttonLabel: string;
  title: string;
  description: string;
}> = [
  {
    id: 'SALES',
    buttonLabel: 'CLEAR SALES & TRANSACTIONS',
    title: 'Sales & Transactions',
    description: 'Clears sales records, associated payments, split-payment allocations, and related transactional records. Current physical stock is preserved.',
  },
  {
    id: 'PURCHASES',
    buttonLabel: 'CLEAR PURCHASE HISTORY',
    title: 'Purchase History',
    description: 'Snapshots current physical stock as opening stock first, then clears purchase history and purchase records without losing inventory.',
  },
  {
    id: 'EXPENDITURES',
    buttonLabel: 'CLEAR DAILY EXPENDITURES',
    title: 'Daily Expenditures',
    description: 'Clears daily expenditure records and their approval statuses.',
  },
  {
    id: 'IN_HOUSE',
    buttonLabel: 'CLEAR IN-HOUSE RECORDS',
    title: 'In-House Records',
    description: 'Clears in-house consumption records, settlements, and outstanding in-house balances.',
  },
  {
    id: 'SHIFTS',
    buttonLabel: 'CLEAR SHIFT RECORDS',
    title: 'Shift Records',
    description: 'Clears shift history and related cash movement records.',
  },
  {
    id: 'OPEN_ORDERS',
    buttonLabel: 'CLEAR OPEN ORDERS',
    title: 'Open Orders',
    description: 'Clears held orders, unfinished orders, and temporary allocations.',
  },
];

export function SettingsPage() {
  const { user } = useAuth();
  const {
    settings,
    refreshCatalog,
    syncState,
    syncing,
    pendingSales,
    pendingPurchases,
    pendingExpenditures,
    totalPendingCount,
    lastSuccessfulSyncAt,
    hybridStatus,
  } = useSync();
  const [shopName, setShopName] = useState(settings.shop_info.name);
  const [tagline, setTagline] = useState(settings.shop_info.tagline);
  const [address, setAddress] = useState(settings.shop_info.address || 'Kilifi, Kenya');
  const [phone, setPhone] = useState(settings.shop_info.phone || '');
  const [taxRate, setTaxRate] = useState(String(settings.tax_config.rate));
  const [taxInclusive, setTaxInclusive] = useState(settings.tax_config.inclusive);
  const [taxLabel, setTaxLabel] = useState(settings.tax_config.label);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [ownerEmail, setOwnerEmail] = useState(user?.email || '');
  const [emailSaving, setEmailSaving] = useState(false);
  const [emailMsg, setEmailMsg] = useState('');
  const [emailErr, setEmailErr] = useState('');
  const [syncLogs, setSyncLogs] = useState<SyncLogEntry[]>([]);
  const [syncLogsLoading, setSyncLogsLoading] = useState(true);
  const [syncLogsError, setSyncLogsError] = useState(false);
  const syncLogsLoaderRef = useRef<ReturnType<typeof createSyncLogsLoader> | null>(null);
  if (!syncLogsLoaderRef.current) {
    syncLogsLoaderRef.current = createSyncLogsLoader(getSyncLogs);
  }
  const [dataCounts, setDataCounts] = useState<Record<string, number>>({});
  const [pendingClear, setPendingClear] = useState<ClearCategory | null>(null);
  const [clearPassword, setClearPassword] = useState('');
  const [clearConfirmed, setClearConfirmed] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearResult, setClearResult] = useState('');
  const [clearError, setClearError] = useState('');
  const [installPromptEvent, setInstallPromptEvent] = useState<any>(null);
  const [pwaInstalledMsg, setPwaInstalledMsg] = useState('');

  const windowsInstaller = resolveWindowsInstallerState(
    (import.meta.env.VITE_WINDOWS_INSTALLER_URL as string | undefined) ||
      hybridStatus?.windowsInstallerUrl
  );

  const loadDataSummary = async () => {
    if (user?.role !== 'ADMIN') return;
    try {
      const res = await apiRequest<{
        counts: Record<string, number>;
      }>('/data-management/summary');
      setDataCounts(res.counts || {});
    } catch {
      // Ignore when offline
    }
  };

  useEffect(() => {
    let active = true;
    setSyncLogsLoading(true);
    syncLogsLoaderRef.current!().then((res) => {
      if (!active || res.stale) return;
      setSyncLogs(res.logs);
      setSyncLogsError(res.error);
      setSyncLogsLoading(false);
    });
    return () => {
      active = false;
    };
  }, [
    pendingSales.length,
    pendingPurchases.length,
    pendingExpenditures.length,
    syncing,
    lastSuccessfulSyncAt,
  ]);

  useEffect(() => {
    loadDataSummary();

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setInstallPromptEvent(e);
    };
    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    };
  }, [user?.role]);

  const handleInstallAndroidPwa = async () => {
    if (!installPromptEvent) return;
    installPromptEvent.prompt();
    const choice = await installPromptEvent.userChoice;
    if (choice?.outcome === 'accepted') {
      setPwaInstalledMsg('Kilifi POS app installation started.');
      setInstallPromptEvent(null);
    }
  };

  const handleConfirmClear = async () => {
    if (!pendingClear || clearing) return;
    setClearError('');
    setClearResult('');
    setClearing(true);
    try {
      const res = await apiRequest<{
        success: boolean;
        category: string;
        deletedCounts: Record<string, number>;
        openingSnapshotsRecorded: number;
      }>('/data-management/clear', {
        method: 'POST',
        body: JSON.stringify({
          category: pendingClear,
          password: clearPassword,
          confirmed: clearConfirmed,
        }),
      });
      const totalDeleted = Object.values(res.deletedCounts || {}).reduce((s, n) => s + Number(n || 0), 0);
      setClearResult(
        `Cleared ${res.category} (${totalDeleted} records removed).` +
          (res.openingSnapshotsRecorded > 0
            ? ` ${res.openingSnapshotsRecorded} opening stock snapshots recorded.`
            : '')
      );
      setPendingClear(null);
      setClearPassword('');
      setClearConfirmed(false);
      await loadDataSummary();
      await refreshCatalog();
    } catch (err: any) {
      setClearError(err?.message || 'Failed to clear operational records');
    } finally {
      setClearing(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setMessage('');
    try {
      await apiRequest('/settings', {
        method: 'PUT',
        body: JSON.stringify({
          shop_info: {
            name: shopName,
            tagline,
            currency: 'KSh',
            address,
            phone,
          },
          tax_config: {
            rate: Number(taxRate || 0),
            inclusive: taxInclusive,
            label: taxLabel || 'VAT',
          },
        }),
      });
      await refreshCatalog();
      setMessage('Settings saved successfully.');
    } catch (err: any) {
      setMessage(err?.message || 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  const handleRegisterEmail = async () => {
    setEmailSaving(true);
    setEmailMsg('');
    setEmailErr('');
    try {
      const res = await apiRequest<{ message: string }>('/auth/register-email', {
        method: 'POST',
        body: JSON.stringify({ email: ownerEmail.trim() }),
      });
      setEmailMsg(res.message);
    } catch (err: any) {
      setEmailErr(err?.message || 'Failed to register email');
    } finally {
      setEmailSaving(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div className="rounded-2xl border border-kilifi-cream-border bg-white p-6 shadow-sm space-y-4">
        <h2 className="font-display text-xl font-bold text-kilifi-chocolate">
          Shop & Tax Configuration
        </h2>
        {message && (
          <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-700">
            {message}
          </div>
        )}
        <div className="space-y-3 text-sm">
          <div>
            <label className="block text-xs font-semibold mb-1">Business Name</label>
            <input
              type="text"
              value={shopName}
              onChange={(e) => setShopName(e.target.value)}
              className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1">Tagline</label>
            <input
              type="text"
              value={tagline}
              onChange={(e) => setTagline(e.target.value)}
              className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold mb-1">Address</label>
              <input
                type="text"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Phone</label>
              <input
                type="text"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
            </div>
          </div>

          <div className="border-t border-kilifi-cream-border pt-3 grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold mb-1">Tax Rate (%)</label>
              <input
                type="number"
                min={0}
                max={100}
                step="0.5"
                value={taxRate}
                onChange={(e) => setTaxRate(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Tax Label</label>
              <input
                type="text"
                value={taxLabel}
                onChange={(e) => setTaxLabel(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2"
              />
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs font-semibold">
            <input
              type="checkbox"
              checked={taxInclusive}
              onChange={(e) => setTaxInclusive(e.target.checked)}
            />
            Prices are tax-inclusive
          </label>
        </div>

        <button
          onClick={handleSave}
          disabled={saving}
          className="inline-flex items-center gap-2 rounded-xl bg-kilifi-pink px-5 py-2.5 text-sm font-semibold text-white hover:bg-kilifi-pink-dark disabled:opacity-50"
        >
          <Save className="h-4 w-4" /> {saving ? 'Saving...' : 'Save Settings'}
        </button>
      </div>

      <div className="rounded-2xl border border-kilifi-cream-border bg-white p-6 shadow-sm space-y-4">
        <h2 className="font-display text-xl font-bold text-kilifi-chocolate">
          Terminal Sync Logs (Local IndexedDB)
        </h2>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
          <div className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream-warm p-3">
            <div className="text-kilifi-chocolate-soft">Sync State</div>
            <div className="mt-0.5 font-bold text-kilifi-chocolate">{syncState}</div>
          </div>
          <div className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream-warm p-3">
            <div className="text-kilifi-chocolate-soft">Pending Offline Queue</div>
            <div
              className={`mt-0.5 font-bold ${
                totalPendingCount > 0 ? 'text-amber-700' : 'text-emerald-700'
              }`}
            >
              {totalPendingCount} total
            </div>
            <div className="mt-0.5 text-[11px] text-kilifi-chocolate-soft">
              Sales: {pendingSales.length} • Purchases: {pendingPurchases.length} • Expenses:{' '}
              {pendingExpenditures.length}
            </div>
          </div>
          <div className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream-warm p-3">
            <div className="text-kilifi-chocolate-soft">Last Successful Sync</div>
            <div className="mt-0.5 font-semibold text-kilifi-chocolate">
              {lastSuccessfulSyncAt
                ? new Date(lastSuccessfulSyncAt).toLocaleString()
                : 'No successful offline sync recorded on this terminal'}
            </div>
          </div>
        </div>

        <div className="space-y-2 max-h-96 overflow-y-auto text-xs">
          {syncLogsLoading && syncLogs.length === 0 ? (
            <p className="text-kilifi-chocolate-soft">Loading terminal sync logs...</p>
          ) : (
            (() => {
              const statusInfo = resolveSyncLogStatusMessage({
                syncLogsError,
                syncLogsCount: syncLogs.length,
                totalPendingCount,
                lastSuccessfulSyncAt,
              });
              return (
                <>
                  {statusInfo.message && (
                    <div
                      className={`rounded-xl border px-3 py-2.5 ${
                        statusInfo.kind === 'IDB_UNAVAILABLE'
                          ? 'border-red-200 bg-red-50 text-red-800'
                          : statusInfo.kind === 'PENDING_QUEUE' ||
                              (statusInfo.kind === 'HAS_LOGS' && totalPendingCount > 0)
                            ? 'border-amber-200 bg-amber-50 text-amber-900'
                            : statusInfo.kind === 'SYNCED_NO_LOGS'
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                              : 'border-kilifi-cream-border bg-kilifi-cream-warm text-kilifi-chocolate-soft'
                      }`}
                    >
                      {statusInfo.message}
                    </div>
                  )}
                  {syncLogs.map((log) => (
                    <div
                      key={log.id}
                      className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream-warm p-2.5"
                    >
                      <div className="flex justify-between font-semibold">
                        <span
                          className={
                            log.status === 'SUCCESS'
                              ? 'text-emerald-700'
                              : log.status === 'CONFLICT'
                              ? 'text-amber-700'
                              : 'text-red-700'
                          }
                        >
                          {log.status}
                        </span>
                        <span className="text-kilifi-chocolate-soft">
                          {new Date(log.timestamp).toLocaleString()}
                        </span>
                      </div>
                      <div className="mt-1">{log.message}</div>
                    </div>
                  ))}
                </>
              );
            })()
          )}
        </div>
      </div>

      {user?.role === 'ADMIN' && (
        <div className="rounded-2xl border border-kilifi-cream-border bg-white p-6 shadow-sm space-y-4 lg:col-span-2">
          <h2 className="font-display text-xl font-bold text-kilifi-chocolate">
            Owner / Administrator Email Registration
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            Current status:{' '}
            {user.email && user.email_verified ? (
              <span className="font-semibold text-emerald-700">Verified ({user.email})</span>
            ) : user.email ? (
              <span className="font-semibold text-amber-700">Pending verification ({user.email})</span>
            ) : (
              <span className="font-semibold text-kilifi-chocolate">Not registered yet (optional until ready)</span>
            )}
          </p>
          {emailMsg && (
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-700">
              {emailMsg}
            </div>
          )}
          {emailErr && (
            <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
              {emailErr}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="email"
              value={ownerEmail}
              onChange={(e) => setOwnerEmail(e.target.value)}
              placeholder="owner@gmail.com"
              className="flex-1 min-w-[240px] rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
            />
            <button
              type="button"
              onClick={handleRegisterEmail}
              disabled={emailSaving || !ownerEmail.trim()}
              className="inline-flex items-center gap-2 rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark disabled:opacity-50"
            >
              <Mail className="h-4 w-4" /> {emailSaving ? 'Sending...' : 'Register & Verify Email'}
            </button>
          </div>
        </div>
      )}

      <div className="rounded-2xl border border-kilifi-cream-border bg-white p-6 shadow-sm space-y-4 lg:col-span-2">
        <div>
          <h2 className="font-display text-xl font-bold text-kilifi-chocolate flex items-center gap-2">
            <Download className="h-5 w-5 text-kilifi-pink" />
            Downloads &amp; Installation
          </h2>
          <p className="text-xs text-kilifi-chocolate-soft mt-0.5">
            Install the POS on Windows terminals or Android devices for fast offline-ready operation.
          </p>
        </div>

        {pwaInstalledMsg && (
          <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-800">
            {pwaInstalledMsg}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Windows PC Application Card */}
          <div className="rounded-2xl border border-kilifi-cream-border bg-kilifi-cream-warm p-5 flex flex-col justify-between gap-4">
            <div className="space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <div className="rounded-xl bg-white p-2 border border-kilifi-cream-border text-kilifi-pink">
                    <Monitor className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="font-bold text-sm text-kilifi-chocolate">Windows PC Application</h3>
                    <p className="text-[11px] text-kilifi-chocolate-soft">
                      Supported platform: {windowsInstaller.platform} &bull; Version {windowsInstaller.version}
                    </p>
                  </div>
                </div>
              </div>
              <p className="text-xs text-kilifi-chocolate-soft">
                Hybrid Windows desktop terminal with a persistent local POS database for uninterrupted offline operation and automatic central-server synchronisation when connected.
              </p>
              <div className="text-[11px] text-kilifi-chocolate-soft font-mono break-all bg-white/70 rounded-lg px-2.5 py-1.5 border border-kilifi-cream-border">
                SHA-256: {windowsInstaller.sha256}
              </div>
              <div className="rounded-xl bg-white border border-kilifi-cream-border p-3 text-xs text-kilifi-chocolate space-y-1">
                <div className="font-semibold">Installation Instructions:</div>
                <ol className="list-decimal pl-4 space-y-0.5 text-kilifi-chocolate-soft">
                  <li>Click <strong>Download Windows Installer</strong>.</li>
                  <li>Run the downloaded installer.</li>
                  <li>Follow the Windows setup wizard.</li>
                  <li>Launch the installed POS.</li>
                  <li>Complete the first-run device enrollment and central-server connection process.</li>
                  <li>Confirm that the local POS database and sync engine initialise successfully.</li>
                </ol>
              </div>
            </div>

            <div className="space-y-2">
              {windowsInstaller.available && windowsInstaller.url ? (
                <a
                  href={windowsInstaller.url}
                  download="Ice Cream Shop Kilifi POS Setup.exe"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-kilifi-pink px-4 py-2.5 text-xs font-bold text-white hover:bg-kilifi-pink-dark transition"
                >
                  <Download className="h-4 w-4" />
                  Download Windows Installer
                </a>
              ) : (
                <>
                  <div className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    Windows installer temporarily unavailable
                  </div>
                  <button
                    type="button"
                    disabled
                    className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-kilifi-pink/40 px-4 py-2.5 text-xs font-bold text-white cursor-not-allowed"
                  >
                    <Download className="h-4 w-4" />
                    Download Windows Installer
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Android Mobile Application (PWA) Card */}
          <div className="rounded-2xl border border-kilifi-cream-border bg-kilifi-cream-warm p-5 flex flex-col justify-between gap-4">
            <div className="space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <div className="rounded-xl bg-white p-2 border border-kilifi-cream-border text-kilifi-pink">
                    <Smartphone className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="font-bold text-sm text-kilifi-chocolate">Android Mobile Application</h3>
                    <p className="text-[11px] text-kilifi-chocolate-soft">
                      Platform: Android (Progressive Web App) &bull; Version 1.0.0
                    </p>
                  </div>
                </div>
              </div>
              <p className="text-xs text-kilifi-chocolate-soft">
                Installable Progressive Web App (no separate APK required). Works offline after the initial successful load and login, and synchronises pending offline transactions automatically when connectivity returns.
              </p>
              <div className="rounded-xl bg-white border border-kilifi-cream-border p-3 text-xs text-kilifi-chocolate space-y-1">
                <div className="font-semibold">Chrome Android Installation:</div>
                <ol className="list-decimal pl-4 space-y-0.5 text-kilifi-chocolate-soft">
                  <li>Open the live HTTPS POS URL in <strong>Google Chrome</strong> on Android.</li>
                  <li>Tap the browser menu (<strong>&#8942;</strong>) and choose <strong>Install App</strong> or <strong>Add to Home Screen</strong>.</li>
                  <li>Open <strong>Kilifi POS</strong> from your Home Screen while online once to cache the app.</li>
                </ol>
                <p className="text-[11px] text-amber-800 pt-1">
                  <strong>Note:</strong> M-Pesa payments cannot be verified offline; offline M-Pesa entries remain <em>NOT CONFIRMED</em> until synced and verified online.
                </p>
              </div>
            </div>

            {installPromptEvent ? (
              <button
                type="button"
                onClick={handleInstallAndroidPwa}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-kilifi-pink px-4 py-2.5 text-xs font-bold text-white hover:bg-kilifi-pink-dark transition"
              >
                <Download className="h-4 w-4" />
                Install Android App (PWA)
              </button>
            ) : (
              <div className="rounded-xl border border-kilifi-cream-border bg-white px-3 py-2 text-xs text-kilifi-chocolate-soft text-center">
                Use Chrome&apos;s <strong>Install App</strong> / <strong>Add to Home Screen</strong> menu on Android to install.
              </div>
            )}
          </div>
        </div>
      </div>

      <DesktopUpdateCard />

      <HybridSettingsPanel />

      {user?.role === 'ADMIN' && (
        <div className="rounded-2xl border border-red-200 bg-white p-6 shadow-sm space-y-4 lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-xl font-bold text-kilifi-chocolate flex items-center gap-2">
                <ShieldAlert className="h-5 w-5 text-red-600" />
                Data Management (Admin Only)
              </h2>
              <p className="text-xs text-kilifi-chocolate-soft mt-0.5">
                Selectively clear operational history with opening-stock preservation, audit logging, and password re-authentication.
              </p>
            </div>
          </div>

          {clearResult && (
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-800">
              {clearResult}
            </div>
          )}
          {clearError && !pendingClear && (
            <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
              {clearError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {CLEAR_OPTIONS.map((opt) => (
              <div
                key={opt.id}
                className="rounded-xl border border-kilifi-cream-border bg-kilifi-cream-warm p-3 flex flex-col justify-between gap-3"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-bold text-kilifi-chocolate">{opt.title}</span>
                    <span className="rounded-full bg-white px-2 py-0.5 text-[11px] font-bold text-kilifi-chocolate border border-kilifi-cream-border">
                      {dataCounts[opt.id] ?? 0} records
                    </span>
                  </div>
                  <p className="text-xs text-kilifi-chocolate-soft mt-1">{opt.description}</p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setClearError('');
                    setClearPassword('');
                    setClearConfirmed(false);
                    setPendingClear(opt.id);
                  }}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-red-300 bg-white px-3 py-2 text-xs font-bold text-red-700 hover:bg-red-50 transition"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {opt.buttonLabel}
                </button>
              </div>
            ))}
          </div>

          <div className="border-t border-red-200 pt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="text-xs text-kilifi-chocolate-soft">
              <strong className="text-red-700">Master Operation:</strong> Clears all 6 operational categories above while preserving users, menu, water products, prices, images, official logo, suppliers, current stock, settings, and security audit logs.
            </div>
            <button
              type="button"
              onClick={() => {
                setClearError('');
                setClearPassword('');
                setClearConfirmed(false);
                setPendingClear('ALL');
              }}
              className="shrink-0 inline-flex items-center justify-center gap-2 rounded-xl bg-red-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-red-700 shadow-sm transition"
            >
              <AlertTriangle className="h-4 w-4" />
              CLEAR ALL OPERATIONAL HISTORY
            </button>
          </div>
        </div>
      )}

      {pendingClear && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl space-y-4">
            <div className="flex items-center gap-2 text-red-700">
              <AlertTriangle className="h-5 w-5 shrink-0" />
              <h3 className="font-display text-lg font-bold">
                Confirm:{' '}
                {pendingClear === 'ALL'
                  ? 'CLEAR ALL OPERATIONAL HISTORY'
                  : CLEAR_OPTIONS.find((o) => o.id === pendingClear)?.buttonLabel}
              </h3>
            </div>

            <div className="rounded-xl bg-red-50 border border-red-200 p-3 text-xs text-red-900 space-y-1">
              <div className="font-bold">Affected Categories &amp; Estimated Records:</div>
              {pendingClear === 'ALL' ? (
                <ul className="list-disc pl-4 space-y-0.5">
                  {CLEAR_OPTIONS.map((o) => (
                    <li key={o.id}>
                      {o.title}: <strong>{dataCounts[o.id] ?? 0}</strong> records
                    </li>
                  ))}
                </ul>
              ) : (
                <div>
                  {CLEAR_OPTIONS.find((o) => o.id === pendingClear)?.title}:{' '}
                  <strong>{dataCounts[pendingClear] ?? 0}</strong> primary records (plus dependent rows).
                </div>
              )}
            </div>

            <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3 text-xs text-emerald-900 space-y-1">
              <div className="font-bold">Always Preserved:</div>
              <p>
                User accounts, menu &amp; water products, categories, flavours, prices, images, official shop logo, suppliers, current physical stock quantities (with opening-stock snapshot), settings, migrations, and security audit logs.
              </p>
            </div>

            {clearError && (
              <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {clearError}
              </div>
            )}

            <div className="space-y-2 text-xs">
              <label className="block font-semibold text-kilifi-chocolate">
                Administrator Password (Required)
              </label>
              <input
                type="password"
                value={clearPassword}
                onChange={(e) => setClearPassword(e.target.value)}
                placeholder="Enter your admin password"
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
              />
              <label className="flex items-start gap-2 pt-1 font-semibold text-kilifi-chocolate">
                <input
                  type="checkbox"
                  checked={clearConfirmed}
                  onChange={(e) => setClearConfirmed(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  I understand this permanently clears the selected operational records and cannot be undone.
                </span>
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={clearing}
                onClick={() => setPendingClear(null)}
                className="rounded-xl border border-kilifi-cream-border px-4 py-2 text-xs font-semibold hover:bg-kilifi-cream"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={clearing || !clearPassword || !clearConfirmed}
                onClick={handleConfirmClear}
                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white hover:bg-red-700 disabled:opacity-50"
              >
                {clearing ? 'Clearing...' : 'Confirm & Clear'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
