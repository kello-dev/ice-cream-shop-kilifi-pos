import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Database,
  HardDrive,
  KeyRound,
  Laptop,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
} from 'lucide-react';
import { apiRequest } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';

interface EnrolledDeviceRow {
  id: string;
  device_name: string;
  terminal_code: string;
  is_active: boolean;
  revoked_at: string | null;
  last_seen_at: string | null;
  last_synced_at: string | null;
  app_version: string | null;
}

interface ActivationCodeRow {
  id: string;
  label: string;
  preset_device_name: string | null;
  preset_terminal_code: string | null;
  created_at: string;
  expires_at: string;
  redeemed_at: string | null;
  redeemed_device_id: string | null;
  revoked_at: string | null;
  created_by_username: string | null;
  redeemed_device_name: string | null;
  redeemed_terminal_code: string | null;
  status: 'ACTIVE' | 'REDEEMED' | 'REVOKED' | 'EXPIRED';
}

interface StockDiscrepancyRow {
  id: string;
  product_name: string;
  receipt_number: string | null;
  terminal_id: string | null;
  expected_available: string | number;
  sold_quantity: string | number;
  shortage_amount: string | number;
  status: string;
  resolution_notes: string | null;
  created_at: string;
}

interface BackupDetail {
  filename: string;
  sizeBytes: number;
  createdAt: string;
  hasSha256: boolean;
  sha256Prefix: string | null;
}

export function HybridSettingsPanel() {
  const { user } = useAuth();
  const { hybridStatus, refreshHybridStatus, triggerHybridSync, refreshCatalog } = useSync();

  const [remoteUrl, setRemoteUrl] = useState(
    hybridStatus?.remoteServerUrl || 'https://ice-cream-shop-kilifi-pos.onrender.com'
  );
  const [deviceName, setDeviceName] = useState(hybridStatus?.deviceName || 'Kilifi POS Desktop');
  const [terminalCode, setTerminalCode] = useState(hybridStatus?.terminalCode || 'COUNTER-1');
  const [enrollUser, setEnrollUser] = useState('');
  const [enrollPass, setEnrollPass] = useState('');
  const [enrolling, setEnrolling] = useState(false);
  const [enrollMsg, setEnrollMsg] = useState('');
  const [enrollErr, setEnrollErr] = useState('');

  const [devices, setDevices] = useState<EnrolledDeviceRow[]>([]);
  const [activationCodes, setActivationCodes] = useState<ActivationCodeRow[]>([]);
  const [acDeviceName, setAcDeviceName] = useState('');
  const [acTerminalCode, setAcTerminalCode] = useState('');
  const [acExpiryMinutes, setAcExpiryMinutes] = useState(30);
  const [acGenerating, setAcGenerating] = useState(false);
  const [acCreatedCode, setAcCreatedCode] = useState<{ code: string; expiresAt: string; label: string } | null>(null);
  const [acErr, setAcErr] = useState('');
  const [acCopied, setAcCopied] = useState(false);
  const [discrepancies, setDiscrepancies] = useState<StockDiscrepancyRow[]>([]);
  const [resolveNotes, setResolveNotes] = useState<Record<string, string>>({});
  const [backups, setBackups] = useState<BackupDetail[]>([]);
  const [backupMsg, setBackupMsg] = useState('');
  const [backupErr, setBackupErr] = useState('');
  const [restoreFilename, setRestoreFilename] = useState<string | null>(null);
  const [restorePassword, setRestorePassword] = useState('');
  const [restoring, setRestoring] = useState(false);

  const loadAdminPanels = useCallback(async () => {
    try {
      const discRes = await apiRequest<{ discrepancies: StockDiscrepancyRow[] }>(
        '/sync/discrepancies?status=OPEN'
      );
      setDiscrepancies(discRes.discrepancies || []);
    } catch {
      // ignore if offline or unauthorized
    }

    if (user?.role === 'ADMIN') {
      try {
        const devRes = await apiRequest<{ devices: EnrolledDeviceRow[] }>('/sync/devices');
        setDevices(devRes.devices || []);
      } catch {
        // ignore
      }
      try {
        const acRes = await apiRequest<{ codes: ActivationCodeRow[] }>('/sync/activation-codes');
        setActivationCodes(acRes.codes || []);
      } catch {
        // ignore
      }
      try {
        const bRes = await apiRequest<{ backups: string[]; backupDetails?: BackupDetail[] }>(
          '/data-management/backups'
        );
        if (bRes.backupDetails) {
          setBackups(bRes.backupDetails);
        } else {
          setBackups(
            (bRes.backups || []).map((filename) => ({
              filename,
              sizeBytes: 0,
              createdAt: '',
              hasSha256: true,
              sha256Prefix: null,
            }))
          );
        }
      } catch {
        // ignore
      }
    }
  }, [user?.role]);

  useEffect(() => {
    loadAdminPanels();
  }, [loadAdminPanels]);

  const handleEnroll = async (e: React.FormEvent) => {
    e.preventDefault();
    setEnrolling(true);
    setEnrollErr('');
    setEnrollMsg('');
    try {
      const enrollPayload = {
        remoteServerUrl: remoteUrl.trim(),
        deviceName: deviceName.trim(),
        terminalCode: terminalCode.trim(),
        username: enrollUser.trim(),
        password: enrollPass,
      };
      const desktopApi = (window as any).kilifiDesktop;
      let res: { deviceId: string; deviceName: string; terminalCode: string };
      if (desktopApi?.hybridEnroll) {
        const ipcRes = await desktopApi.hybridEnroll(enrollPayload);
        if (!ipcRes?.ok) {
          throw new Error(ipcRes?.data?.error || 'Device enrollment failed');
        }
        res = ipcRes.data;
      } else {
        res = await apiRequest<{ deviceId: string; deviceName: string; terminalCode: string }>(
          '/hybrid/enroll',
          {
            method: 'POST',
            body: JSON.stringify(enrollPayload),
          }
        );
      }
      setEnrollPass('');
      setEnrollMsg(
        `Enrolled ${res.deviceName} (${res.terminalCode}) and pulled initial central catalog/users snapshot.`
      );
      await refreshHybridStatus();
      await refreshCatalog();
      await loadAdminPanels();
    } catch (err: any) {
      setEnrollErr(err?.message || 'Device enrollment failed');
    } finally {
      setEnrolling(false);
    }
  };

  const handleRevokeDevice = async (id: string) => {
    if (!window.confirm('Revoke this desktop device? It will no longer sync or allow offline login.')) return;
    try {
      await apiRequest(`/sync/devices/${id}/revoke`, { method: 'POST' });
      await loadAdminPanels();
    } catch (err: any) {
      setEnrollErr(err?.message || 'Failed to revoke device');
    }
  };

  const handleGenerateActivationCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setAcGenerating(true);
    setAcErr('');
    setAcCopied(false);
    setAcCreatedCode(null);
    try {
      const payload: Record<string, any> = { expiresInMinutes: acExpiryMinutes };
      if (acDeviceName.trim()) payload.deviceName = acDeviceName.trim();
      if (acTerminalCode.trim()) payload.terminalCode = acTerminalCode.trim();
      const res = await apiRequest<{ code: string; expiresAt: string; label: string }>('/sync/activation-codes', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setAcCreatedCode({ code: res.code, expiresAt: res.expiresAt, label: res.label });
      setAcDeviceName('');
      setAcTerminalCode('');
      await loadAdminPanels();
    } catch (err: any) {
      setAcErr(err?.message || 'Failed to generate activation code');
    } finally {
      setAcGenerating(false);
    }
  };

  const handleRevokeActivationCode = async (id: string) => {
    if (!window.confirm('Revoke this unused activation code?')) return;
    setAcErr('');
    try {
      await apiRequest(`/sync/activation-codes/${id}/revoke`, { method: 'POST' });
      await loadAdminPanels();
    } catch (err: any) {
      setAcErr(err?.message || 'Failed to revoke activation code');
    }
  };

  const handleCopyActivationCode = async () => {
    if (!acCreatedCode?.code) return;
    try {
      await navigator.clipboard.writeText(acCreatedCode.code);
      setAcCopied(true);
      setTimeout(() => setAcCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleResolveDiscrepancy = async (id: string) => {
    try {
      await apiRequest(`/sync/discrepancies/${id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({
          resolutionNotes: resolveNotes[id]?.trim() || 'Reviewed and adjusted stock',
        }),
      });
      await loadAdminPanels();
    } catch (err: any) {
      setBackupErr(err?.message || 'Failed to resolve stock discrepancy');
    }
  };

  const handleCreateBackup = async () => {
    setBackupMsg('');
    setBackupErr('');
    try {
      const res = await apiRequest<{ backupFile: string; backupSha256: string }>(
        '/data-management/backups/create',
        { method: 'POST' }
      );
      setBackupMsg(`Created verified backup: ${res.backupFile} (SHA-256: ${res.backupSha256.slice(0, 12)}...)`);
      await loadAdminPanels();
    } catch (err: any) {
      setBackupErr(err?.message || 'Backup creation failed');
    }
  };

  const handleVerifyBackup = async (filename: string) => {
    setBackupMsg('');
    setBackupErr('');
    try {
      const res = await apiRequest<{ valid: boolean; sha256: string }>(
        `/data-management/backups/${encodeURIComponent(filename)}/verify`,
        { method: 'POST' }
      );
      setBackupMsg(`Verified ${filename}: SHA-256 ${res.sha256.slice(0, 12)}... OK`);
    } catch (err: any) {
      setBackupErr(err?.message || 'Backup verification failed');
    }
  };

  const handleRestoreBackup = async () => {
    if (!restoreFilename || !restorePassword) return;
    setRestoring(true);
    setBackupMsg('');
    setBackupErr('');
    try {
      const res = await apiRequest<{ restoredFrom: string; preRestoreBackup?: string }>(
        `/data-management/backups/${encodeURIComponent(restoreFilename)}/restore`,
        {
          method: 'POST',
          body: JSON.stringify({ password: restorePassword, confirmed: true }),
        }
      );
      setBackupMsg(
        `Restored from ${res.restoredFrom}. Pre-restore safety snapshot saved as ${res.preRestoreBackup || 'verified backup'}.`
      );
      setRestoreFilename(null);
      setRestorePassword('');
      await refreshCatalog();
      await loadAdminPanels();
    } catch (err: any) {
      setBackupErr(err?.message || 'Backup restore failed');
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="space-y-6">
      {hybridStatus?.hybridMode && (
        <div className="rounded-2xl border border-sky-200 bg-white p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Laptop className="h-5 w-5 text-sky-700" />
              <div>
                <h2 className="font-display text-lg font-bold text-kilifi-chocolate">
                  Hybrid Desktop Enrollment &amp; Local Engine
                </h2>
                <p className="text-xs text-kilifi-chocolate-soft">
                  Local Engine: <strong>{hybridStatus.dbEngine}</strong> • Version:{' '}
                  <strong>{hybridStatus.appVersion}</strong> • Outbox Pending:{' '}
                  <strong>{hybridStatus.outbox?.pending ?? 0}</strong>
                </p>
              </div>
            </div>
            {hybridStatus.enrolled && !hybridStatus.revoked && (
              <button
                type="button"
                onClick={() => triggerHybridSync()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-sky-700 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-800"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Sync with Central Server
              </button>
            )}
          </div>

          {enrollMsg && (
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-800">
              {enrollMsg}
            </div>
          )}
          {enrollErr && (
            <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
              {enrollErr}
            </div>
          )}

          <form onSubmit={handleEnroll} className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div>
              <label className="block font-semibold text-kilifi-chocolate mb-1">Central Server URL</label>
              <input
                type="url"
                required
                value={remoteUrl}
                onChange={(e) => setRemoteUrl(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block font-semibold text-kilifi-chocolate mb-1">Device Name</label>
              <input
                type="text"
                required
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block font-semibold text-kilifi-chocolate mb-1">Terminal Code</label>
              <input
                type="text"
                required
                value={terminalCode}
                onChange={(e) => setTerminalCode(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block font-semibold text-kilifi-chocolate mb-1">Central Admin Username</label>
              <input
                type="text"
                required
                value={enrollUser}
                onChange={(e) => setEnrollUser(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block font-semibold text-kilifi-chocolate mb-1">Central Admin Password</label>
              <input
                type="password"
                required
                value={enrollPass}
                onChange={(e) => setEnrollPass(e.target.value)}
                className="w-full rounded-xl border border-kilifi-cream-border px-3 py-2 text-sm"
              />
            </div>
            <div className="flex items-end">
              <button
                type="submit"
                disabled={enrolling}
                className="rounded-xl bg-kilifi-pink px-4 py-2 text-xs font-bold text-white hover:bg-kilifi-pink-dark disabled:opacity-50"
              >
                {enrolling ? 'Enrolling & Syncing...' : hybridStatus.enrolled ? 'Re-Enroll / Refresh Device' : 'Enroll This Computer'}
              </button>
            </div>
          </form>
        </div>
      )}

      {(user?.role === 'ADMIN' || user?.role === 'MANAGER') && (
        <div className="rounded-2xl border border-amber-200 bg-white p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-amber-600" />
              <h2 className="font-display text-lg font-bold text-kilifi-chocolate">
                Offline Oversell &amp; Stock Discrepancies ({discrepancies.length} Open)
              </h2>
            </div>
            <button
              type="button"
              onClick={loadAdminPanels}
              className="rounded-xl border border-kilifi-cream-border px-3 py-1.5 text-xs font-semibold hover:bg-kilifi-cream"
            >
              Refresh
            </button>
          </div>
          {discrepancies.length === 0 ? (
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-800 flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4" /> No open offline stock discrepancies.
            </div>
          ) : (
            <div className="space-y-2">
              {discrepancies.map((d) => (
                <div
                  key={d.id}
                  className="rounded-xl border border-amber-200 bg-amber-50/40 p-3 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div>
                    <div className="font-bold text-kilifi-chocolate">
                      {d.product_name} — Shortage: {d.shortage_amount}
                    </div>
                    <div className="text-kilifi-chocolate-soft">
                      Receipt: {d.receipt_number || 'N/A'} • Terminal: {d.terminal_id || 'N/A'} • Expected:{' '}
                      {d.expected_available}, Sold: {d.sold_quantity}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      placeholder="Resolution notes"
                      value={resolveNotes[d.id] || ''}
                      onChange={(e) => setResolveNotes((prev) => ({ ...prev, [d.id]: e.target.value }))}
                      className="rounded-lg border border-kilifi-cream-border px-2.5 py-1.5 text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => handleResolveDiscrepancy(d.id)}
                      className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-700"
                    >
                      Resolve
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {user?.role === 'ADMIN' && (
        <div className="rounded-2xl border border-kilifi-cream-border bg-white p-5 space-y-3">
          <div className="flex items-center gap-2">
            <HardDrive className="h-5 w-5 text-kilifi-chocolate" />
            <h2 className="font-display text-lg font-bold text-kilifi-chocolate">
              Enrolled Hybrid Devices ({devices.length})
            </h2>
          </div>
          {devices.length === 0 ? (
            <p className="text-xs text-kilifi-chocolate-soft">No desktop devices registered on this node yet.</p>
          ) : (
            <div className="space-y-2">
              {devices.map((dev) => (
                <div
                  key={dev.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-kilifi-cream-border p-3 text-xs"
                >
                  <div>
                    <div className="font-bold text-kilifi-chocolate">
                      {dev.device_name} ({dev.terminal_code})
                    </div>
                    <div className="text-kilifi-chocolate-soft">
                      ID: {dev.id} • Last Sync:{' '}
                      {dev.last_synced_at ? new Date(dev.last_synced_at).toLocaleString() : 'Never'}
                    </div>
                  </div>
                  {dev.is_active && !dev.revoked_at ? (
                    <button
                      type="button"
                      onClick={() => handleRevokeDevice(dev.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-red-300 px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50"
                    >
                      <ShieldOff className="h-3.5 w-3.5" />
                      Revoke
                    </button>
                  ) : (
                    <span className="rounded-full bg-red-100 px-2.5 py-0.5 text-[11px] font-bold text-red-700">
                      REVOKED
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {user?.role === 'ADMIN' && (
        <div className="rounded-2xl border border-kilifi-cream-border bg-white p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="h-5 w-5 text-kilifi-pink" />
              <div>
                <h2 className="font-display text-lg font-bold text-kilifi-chocolate">
                  Terminal Activation Codes
                </h2>
                <p className="text-xs text-kilifi-chocolate-soft">
                  Generate a one-time code so a new Windows POS terminal can register itself without your admin password.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={loadAdminPanels}
              className="inline-flex items-center gap-1 rounded-lg border border-kilifi-cream-border px-2.5 py-1 text-xs font-semibold text-kilifi-chocolate hover:bg-kilifi-cream"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>
          </div>

          <form onSubmit={handleGenerateActivationCode} className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <input
              type="text"
              value={acDeviceName}
              onChange={(e) => setAcDeviceName(e.target.value)}
              placeholder="Terminal Name (e.g. Front Counter)"
              className="rounded-xl border border-kilifi-cream-border px-3 py-2 text-xs text-kilifi-chocolate"
            />
            <input
              type="text"
              value={acTerminalCode}
              onChange={(e) => setAcTerminalCode(e.target.value.toUpperCase())}
              placeholder="Terminal Code (e.g. COUNTER-2)"
              className="rounded-xl border border-kilifi-cream-border px-3 py-2 text-xs text-kilifi-chocolate"
            />
            <select
              value={acExpiryMinutes}
              onChange={(e) => setAcExpiryMinutes(Number(e.target.value))}
              className="rounded-xl border border-kilifi-cream-border px-3 py-2 text-xs text-kilifi-chocolate bg-white"
            >
              <option value={15}>Expires in 15 minutes</option>
              <option value={30}>Expires in 30 minutes</option>
              <option value={60}>Expires in 1 hour</option>
              <option value={360}>Expires in 6 hours</option>
              <option value={1440}>Expires in 24 hours</option>
            </select>
            <button
              type="submit"
              disabled={acGenerating}
              className="rounded-xl bg-kilifi-pink px-4 py-2 text-xs font-bold text-white hover:bg-kilifi-pink-dark disabled:opacity-60"
            >
              {acGenerating ? 'Generating...' : 'Generate Activation Code'}
            </button>
          </form>

          {acErr && (
            <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
              {acErr}
            </div>
          )}

          {acCreatedCode && (
            <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 space-y-2">
              <div className="text-xs font-bold text-amber-900">
                One-Time Activation Code ({acCreatedCode.label})
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <code className="rounded-lg bg-white border border-amber-200 px-3 py-1.5 text-base font-mono font-bold tracking-wider text-kilifi-chocolate">
                  {acCreatedCode.code}
                </code>
                <button
                  type="button"
                  onClick={handleCopyActivationCode}
                  className="inline-flex items-center gap-1 rounded-lg bg-kilifi-chocolate px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90"
                >
                  <Copy className="h-3.5 w-3.5" />
                  {acCopied ? 'Copied!' : 'Copy Code'}
                </button>
              </div>
              <p className="text-[11px] text-amber-800">
                Warning: This plaintext code is shown only once and cannot be retrieved later. Expires{' '}
                {new Date(acCreatedCode.expiresAt).toLocaleString()}.
              </p>
            </div>
          )}

          {activationCodes.length > 0 && (
            <div className="space-y-2">
              {activationCodes.map((ac) => (
                <div
                  key={ac.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-kilifi-cream-border p-3 text-xs"
                >
                  <div>
                    <div className="font-bold text-kilifi-chocolate">
                      {ac.label}{' '}
                      {ac.preset_terminal_code ? `(${ac.preset_terminal_code})` : ''}
                    </div>
                    <div className="text-kilifi-chocolate-soft">
                      Created: {new Date(ac.created_at).toLocaleString()} • Expires:{' '}
                      {new Date(ac.expires_at).toLocaleString()}
                      {ac.redeemed_at
                        ? ` • Redeemed by ${ac.redeemed_device_name || 'Terminal'} (${ac.redeemed_terminal_code || ''}) on ${new Date(ac.redeemed_at).toLocaleString()}`
                        : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                        ac.status === 'ACTIVE'
                          ? 'bg-emerald-100 text-emerald-800'
                          : ac.status === 'REDEEMED'
                          ? 'bg-blue-100 text-blue-800'
                          : 'bg-red-100 text-red-700'
                      }`}
                    >
                      {ac.status}
                    </span>
                    {ac.status === 'ACTIVE' && (
                      <button
                        type="button"
                        onClick={() => handleRevokeActivationCode(ac.id)}
                        className="rounded-lg border border-red-300 px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50"
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {user?.role === 'ADMIN' && (
        <div className="rounded-2xl border border-kilifi-cream-border bg-white p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Database className="h-5 w-5 text-kilifi-chocolate" />
              <h2 className="font-display text-lg font-bold text-kilifi-chocolate">
                Verified Local Backups &amp; Recovery
              </h2>
            </div>
            <button
              type="button"
              onClick={handleCreateBackup}
              className="inline-flex items-center gap-1.5 rounded-xl bg-kilifi-pink px-3 py-1.5 text-xs font-bold text-white hover:bg-kilifi-pink-dark"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              Create Backup Now
            </button>
          </div>
          {backupMsg && (
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-800">
              {backupMsg}
            </div>
          )}
          {backupErr && (
            <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
              {backupErr}
            </div>
          )}
          {backups.length === 0 ? (
            <p className="text-xs text-kilifi-chocolate-soft">No backups created yet.</p>
          ) : (
            <div className="space-y-2">
              {backups.map((b) => (
                <div
                  key={b.filename}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-kilifi-cream-border p-3 text-xs"
                >
                  <div>
                    <div className="font-semibold text-kilifi-chocolate">{b.filename}</div>
                    <div className="text-kilifi-chocolate-soft">
                      {b.sizeBytes ? `${Math.round(b.sizeBytes / 1024)} KB` : ''}
                      {b.sha256Prefix ? ` • SHA-256: ${b.sha256Prefix}...` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleVerifyBackup(b.filename)}
                      className="rounded-lg border border-kilifi-cream-border px-2.5 py-1 text-xs font-semibold hover:bg-kilifi-cream"
                    >
                      Verify
                    </button>
                    <button
                      type="button"
                      onClick={() => setRestoreFilename(b.filename)}
                      className="rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100"
                    >
                      Restore
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {restoreFilename && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs space-y-2">
              <div className="font-bold text-amber-900">
                Restore from {restoreFilename} (a pre-restore safety backup will be created automatically)
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  placeholder="Administrator password"
                  value={restorePassword}
                  onChange={(e) => setRestorePassword(e.target.value)}
                  className="rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs"
                />
                <button
                  type="button"
                  disabled={restoring || !restorePassword}
                  onClick={handleRestoreBackup}
                  className="rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-800 disabled:opacity-50"
                >
                  {restoring ? 'Restoring...' : 'Confirm Restore'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setRestoreFilename(null);
                    setRestorePassword('');
                  }}
                  className="rounded-lg border border-kilifi-cream-border bg-white px-3 py-1.5 text-xs font-semibold"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
