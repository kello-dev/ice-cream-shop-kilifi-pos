import React, { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CheckCircle2, Mail, ShieldAlert } from 'lucide-react';
import { apiRequest } from '../api/client';
import { BrandLogo } from '../components/BrandLogo';
import { useAuth } from '../context/AuthContext';

export function VerifyEmailPage() {
  const [searchParams] = useSearchParams();
  const { user, logout } = useAuth();
  const token = searchParams.get('token')?.trim() || '';
  const isPendingMode = searchParams.get('pending') === '1';

  const [status, setStatus] = useState<'idle' | 'verifying' | 'success' | 'error'>(
    token ? 'verifying' : 'idle'
  );
  const [message, setMessage] = useState('');
  const [resendEmail, setResendEmail] = useState(user?.email || '');
  const [resendNotice, setResendNotice] = useState('');
  const [resendError, setResendError] = useState('');
  const [resending, setResending] = useState(false);

  const submittedTokenRef = useRef<string | null>(null);

  useEffect(() => {
    if (!token || submittedTokenRef.current === token) return;
    submittedTokenRef.current = token;

    setStatus('verifying');
    setMessage('');

    apiRequest<{ message: string }>('/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify({ token }),
    })
      .then((res) => {
        setStatus('success');
        setMessage(
          res.message || 'Email verified successfully. You may now access protected POS functions.'
        );
      })
      .catch((err: any) => {
        setStatus('error');
        setMessage(
          err?.message || 'Verification link is invalid, expired, or has already been used.'
        );
      });
  }, [token]);

  const handleResend = async (e: React.FormEvent) => {
    e.preventDefault();
    setResendNotice('');
    setResendError('');

    const trimmed = resendEmail.trim();
    if (!trimmed) {
      setResendError('Please enter your registered email address.');
      return;
    }

    setResending(true);
    try {
      const res = await apiRequest<{ message: string }>('/auth/resend-verification', {
        method: 'POST',
        body: JSON.stringify({ email: trimmed }),
      });
      setResendNotice(
        res.message ||
          'If an unverified active account exists for that email, a verification link has been sent.'
      );
    } catch (err: any) {
      setResendError(err?.message || 'Unable to resend verification email right now.');
    } finally {
      setResending(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-kilifi-cream via-kilifi-cream-warm to-kilifi-pink-light/60 p-4">
      <div className="w-full max-w-md rounded-3xl bg-white p-8 shadow-xl border border-kilifi-cream-border space-y-5">
        <div className="flex justify-center">
          <BrandLogo />
        </div>

        <h2 className="text-center text-lg font-semibold text-kilifi-chocolate">
          Administrator Email Verification
        </h2>

        {status === 'verifying' && (
          <div className="rounded-xl bg-kilifi-cream-warm border border-kilifi-cream-border p-4 text-center text-sm text-kilifi-chocolate-soft">
            Verifying your email link...
          </div>
        )}

        {status === 'success' && (
          <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-4 text-sm text-emerald-800 space-y-3">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0 mt-0.5" />
              <span>{message}</span>
            </div>
            <Link
              to="/login"
              onClick={() => {
                if (user) logout();
              }}
              className="block w-full text-center rounded-xl bg-kilifi-pink py-2.5 text-sm font-semibold text-white hover:bg-kilifi-pink-dark transition"
            >
              Continue to Sign In
            </Link>
          </div>
        )}

        {status === 'error' && (
          <div className="rounded-xl bg-red-50 border border-red-200 p-4 text-sm text-red-700 flex items-start gap-2.5">
            <ShieldAlert className="h-5 w-5 text-red-600 shrink-0 mt-0.5" />
            <span>{message}</span>
          </div>
        )}

        {(status === 'idle' || status === 'error') && (
          <div className="space-y-4">
            {isPendingMode && status === 'idle' && (
              <div className="rounded-xl bg-amber-50 border border-amber-200 p-3.5 text-xs text-amber-900">
                Your administrator account email must be verified before accessing protected POS
                functions. Check your inbox for the verification link or request a new one below.
              </div>
            )}

            <form onSubmit={handleResend} className="space-y-3">
              <label className="block text-xs font-semibold uppercase tracking-wider text-kilifi-chocolate-soft">
                Resend Verification Link
              </label>
              <div className="relative">
                <Mail className="absolute left-3.5 top-3 h-4 w-4 text-kilifi-chocolate-soft" />
                <input
                  type="email"
                  required
                  value={resendEmail}
                  onChange={(e) => setResendEmail(e.target.value)}
                  placeholder="admin@icecreamshopkilifi.co.ke"
                  className="w-full rounded-xl border border-kilifi-cream-border bg-kilifi-cream pl-10 pr-3 py-2.5 text-sm focus:border-kilifi-pink focus:outline-none focus:ring-2 focus:ring-kilifi-pink/20"
                />
              </div>

              {resendError && (
                <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                  {resendError}
                </div>
              )}
              {resendNotice && (
                <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-800">
                  {resendNotice}
                </div>
              )}

              <button
                type="submit"
                disabled={resending}
                className="w-full rounded-xl bg-kilifi-pink py-2.5 text-sm font-semibold text-white hover:bg-kilifi-pink-dark transition disabled:opacity-60"
              >
                {resending ? 'Sending...' : 'Resend Verification Email'}
              </button>
            </form>
          </div>
        )}

        <div className="text-center pt-1">
          <Link
            to="/login"
            onClick={() => {
              if (user) logout();
            }}
            className="text-xs font-medium text-kilifi-pink hover:underline"
          >
            Back to Staff Sign In
          </Link>
        </div>
      </div>
    </div>
  );
}
