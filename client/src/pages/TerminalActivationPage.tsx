import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle, CheckCircle2, KeyRound, Loader2, RefreshCw, ShieldAlert } from 'lucide-react';
import { apiRequest } from '../api/client';
import { BrandLogo } from '../components/BrandLogo';
import { useSync } from '../context/SyncContext';

export function TerminalActivationPage() {
  const { hybridStatus, refreshHybridStatus, refreshCatalog } = useSync();
  const navigate = useNavigate();

  const [activationCode, setActivationCode] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [terminalCode, setTerminalCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [canRetry, setCanRetry] = useState(false);
  const [successInfo, setSuccessInfo] = useState<{ deviceName: string; terminalCode: string } | null>(null);

  useEffect(() => {
    if (hybridStatus && hybridStatus.hybridMode && hybridStatus.enrolled && !hybridStatus.revoked && !successInfo) {
      navigate('/login', { replace: true });
    }
  }, [hybridStatus, navigate, successInfo]);

  const handleActivate = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setError('');
    setCanRetry(false);

    const trimmedCode = activationCode.trim();
    if (!trimmedCode) {
      setError('Please enter the one-time activation code from your shop administrator.');
      return;
    }

    setSubmitting(true);
    try {
      const payload: Record<string, string> = { activationCode: trimmedCode };
      if (deviceName.trim()) payload.deviceName = deviceName.trim();
      if (terminalCode.trim()) payload.terminalCode = terminalCode.trim();

      const desktopApi = (window as any).kilifiDesktop;
      let res: { success: boolean; deviceName: string; terminalCode: string; synced: boolean };
      if (desktopApi?.hybridActivate) {
        const ipcRes = await desktopApi.hybridActivate(payload);
        if (!ipcRes?.ok) {
          const err: any = new Error(
            ipcRes?.data?.error || 'Unable to register this terminal. Please check the code and try again.'
          );
          err.code = ipcRes?.data?.code;
          err.status = ipcRes?.status || 500;
          throw err;
        }
        res = ipcRes.data;
      } else {
        res = await apiRequest<{
          success: boolean;
          deviceName: string;
          terminalCode: string;
          synced: boolean;
        }>('/hybrid/activate', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }

      setSuccessInfo({
        deviceName: res.deviceName,
        terminalCode: res.terminalCode,
      });
      await refreshHybridStatus();
      await refreshCatalog();
      setTimeout(() => {
        navigate('/login', { replace: true });
      }, 1500);
    } catch (err: any) {
      const code = String(err?.code || '');
      const status = Number(err?.status || 0);
      if (code === 'CENTRAL_UNREACHABLE' || status === 503 || status >= 500) {
        setCanRetry(true);
        setError(
          err?.message ||
            'Could not reach the shop server. Please check your internet connection and click Retry.'
        );
      } else {
        setError(err?.message || 'Unable to register this terminal. Please check the code and try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const isRevoked = Boolean(hybridStatus?.revoked);

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-kilifi-cream via-kilifi-cream-warm to-kilifi-pink-light/60 p-4">
      <div className="w-full max-w-lg rounded-3xl bg-white p-8 shadow-xl border border-kilifi-cream-border">
        <div className="flex justify-center mb-4">
          <BrandLogo />
        </div>

        <div className="text-center mb-6">
          <p className="text-[11px] font-bold uppercase tracking-widest text-kilifi-pink mb-1">
            ICE CREAM SHOP KILIFI
          </p>
          <h1 className="text-xl font-display font-bold text-kilifi-chocolate">
            Welcome! Register This POS Terminal
          </h1>
        </div>

        {isRevoked ? (
          <div className="rounded-2xl border border-red-200 bg-red-50 p-5 text-sm text-red-800 space-y-2">
            <div className="flex items-center gap-2 font-bold">
              <ShieldAlert className="h-5 w-5 text-red-600 shrink-0" />
              <span>Terminal Access Revoked</span>
            </div>
            <p className="text-xs leading-relaxed">
              This POS terminal has been deactivated by a shop administrator. Please contact your administrator to
              verify or issue a new terminal setup.
            </p>
          </div>
        ) : successInfo ? (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-6 text-center space-y-3">
            <CheckCircle2 className="h-10 w-10 text-emerald-600 mx-auto" />
            <h2 className="text-base font-bold text-emerald-900">Terminal Registered &amp; Synced!</h2>
            <p className="text-xs text-emerald-800">
              <strong>{successInfo.deviceName}</strong> ({successInfo.terminalCode}) is ready. Taking you to Staff
              Sign In...
            </p>
          </div>
        ) : (
          <>
            <ol className="mb-6 rounded-2xl bg-kilifi-cream/70 border border-kilifi-cream-border p-4 space-y-1.5 text-xs text-kilifi-chocolate">
              <li>
                <strong>1.</strong> Ask your shop administrator for a one-time activation code.
              </li>
              <li>
                <strong>2.</strong> Enter the activation code below.
              </li>
              <li>
                <strong>3.</strong> Click <strong>Register &amp; Set Up POS</strong>.
              </li>
            </ol>

            {error && (
              <div className="mb-4 rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-xs text-red-800 space-y-2">
                <div className="flex items-start gap-2">
                  <AlertCircle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
                {canRetry && (
                  <button
                    type="button"
                    onClick={() => handleActivate()}
                    disabled={submitting}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-red-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-800 disabled:opacity-60"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retry Connection
                  </button>
                )}
              </div>
            )}

            <form onSubmit={handleActivate} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-kilifi-chocolate-soft mb-1.5">
                  One-Time Activation Code
                </label>
                <div className="relative">
                  <KeyRound className="absolute left-3.5 top-3 h-4 w-4 text-kilifi-chocolate-soft" />
                  <input
                    type="text"
                    required
                    autoFocus
                    value={activationCode}
                    onChange={(e) => setActivationCode(e.target.value.toUpperCase())}
                    placeholder="XXXX-XXXX-XXXX-XXXX"
                    className="w-full rounded-xl border border-kilifi-cream-border bg-white pl-10 pr-3.5 py-2.5 text-sm font-mono tracking-wider text-kilifi-chocolate focus:border-kilifi-pink focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-kilifi-chocolate-soft mb-1.5">
                    Terminal Name <span className="font-normal lowercase">(if not preset)</span>
                  </label>
                  <input
                    type="text"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    placeholder="e.g. Front Counter"
                    className="w-full rounded-xl border border-kilifi-cream-border bg-white px-3.5 py-2 text-sm text-kilifi-chocolate focus:border-kilifi-pink focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-kilifi-chocolate-soft mb-1.5">
                    Terminal Code <span className="font-normal lowercase">(if not preset)</span>
                  </label>
                  <input
                    type="text"
                    value={terminalCode}
                    onChange={(e) => setTerminalCode(e.target.value.toUpperCase())}
                    placeholder="e.g. COUNTER-2"
                    className="w-full rounded-xl border border-kilifi-cream-border bg-white px-3.5 py-2 text-sm text-kilifi-chocolate focus:border-kilifi-pink focus:outline-none"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-kilifi-pink py-3 text-sm font-bold text-white shadow-sm hover:bg-kilifi-pink-dark disabled:opacity-60"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Registering &amp; Syncing POS...
                  </>
                ) : (
                  'Register & Set Up POS'
                )}
              </button>
            </form>

            <div className="mt-5 text-center">
              <Link
                to="/login?manual=1"
                className="text-xs font-medium text-kilifi-chocolate-soft hover:text-kilifi-pink underline"
              >
                Administrator Sign-In Instead
              </Link>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
