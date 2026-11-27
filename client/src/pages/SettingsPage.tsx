import { useEffect, useState } from 'react';
import { Mail, Save } from 'lucide-react';
import { apiRequest } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { getSyncLogs } from '../db/indexedDb';

export function SettingsPage() {
  const { user } = useAuth();
  const { settings, refreshCatalog } = useSync();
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
  const [syncLogs, setSyncLogs] = useState<any[]>([]);

  useEffect(() => {
    getSyncLogs().then(setSyncLogs);
  }, []);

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
        <div className="space-y-2 max-h-96 overflow-y-auto text-xs">
          {syncLogs.length === 0 ? (
            <p className="text-kilifi-chocolate-soft">No offline sync events recorded on this terminal.</p>
          ) : (
            syncLogs.map((log) => (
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
            ))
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
    </div>
  );
}
