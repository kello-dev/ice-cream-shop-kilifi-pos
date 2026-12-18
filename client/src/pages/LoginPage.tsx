import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Mail, User as UserIcon } from 'lucide-react';
import { ApiError, apiRequest } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { BrandLogo } from '../components/BrandLogo';
import { PasswordInput } from '../components/PasswordInput';

export function LoginPage() {
  const { login, logout } = useAuth();
  const { hybridStatus } = useSync();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const manualSignIn = searchParams.get('manual') === '1';

  useEffect(() => {
    if (!manualSignIn && hybridStatus?.hybridMode && (!hybridStatus.enrolled || hybridStatus.revoked)) {
      navigate('/activate', { replace: true });
    }
  }, [hybridStatus, manualSignIn, navigate]);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [slowConnectNotice, setSlowConnectNotice] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!submitting) {
      setSlowConnectNotice(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setSlowConnectNotice(true);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [submitting]);

  const [verificationRequired, setVerificationRequired] = useState(false);
  const [resendEmail, setResendEmail] = useState('');
  const [resending, setResending] = useState(false);
  const [resendNotice, setResendNotice] = useState('');
  const [resendError, setResendError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || submitting) {
      return;
    }
    submittingRef.current = true;
    setError('');
    setVerificationRequired(false);
    setResendNotice('');
    setResendError('');
    setSubmitting(true);
    try {
      const signedInUser = await login(username, password);
      if (signedInUser.role === 'ADMIN' && signedInUser.email_verified === false) {
        logout();
        setVerificationRequired(true);
        setResendEmail(signedInUser.email || '');
        setError('Administrator email verification is required before accessing protected functions.');
        return;
      }
      navigate('/');
    } catch (err: any) {
      if (err?.code === 'EMAIL_VERIFICATION_REQUIRED') {
        setVerificationRequired(true);
      }
      if (err instanceof ApiError && err.status === 0) {
        setError(
          err.message ||
            'Unable to reach the POS server. Please check your internet connection and try again.'
        );
      } else {
        setError(err?.message || 'Sign in failed');
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleResendVerification = async (e: React.FormEvent) => {
    e.preventDefault();
    setResendNotice('');
    setResendError('');
    const trimmed = resendEmail.trim();
    if (!trimmed) {
      setResendError('Please enter your administrator email address.');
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
      setResendError(err?.message || 'Unable to resend verification email.');
    } finally {
      setResending(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-kilifi-cream via-kilifi-cream-warm to-kilifi-pink-light/60 p-4">
      <div className="w-full max-w-md rounded-3xl bg-white p-8 shadow-xl border border-kilifi-cream-border">
        <div className="flex justify-center mb-6">
          <BrandLogo />
        </div>

        <h2 className="text-center text-lg font-semibold text-kilifi-chocolate mb-1">
          Staff POS Sign In
        </h2>
        <p className="text-center text-xs text-kilifi-chocolate-soft mb-6">
          Enter your assigned terminal credentials
        </p>

        {error && (
          <div className="mb-4 rounded-xl bg-red-50 border border-red-200 px-4 py-2.5 text-sm text-red-700">
            {error}
          </div>
        )}

        {submitting && slowConnectNotice && (
          <div className="mb-4 rounded-xl bg-amber-50 border border-amber-200 px-4 py-2.5 text-xs text-amber-800">
            Connecting to the POS server... If the server was idle, waking it up can take up to 60 seconds.
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-kilifi-chocolate-soft mb-1.5">
              Username
            </label>
            <div className="relative">
              <UserIcon className="absolute left-3.5 top-3 h-4 w-4 text-kilifi-chocolate-soft" />
              <input
                type="text"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="e.g. admin or cashier1"
                className="w-full rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-10 py-2.5 text-sm focus:border-kilifi-pink focus:outline-none focus:ring-2 focus:ring-kilifi-pink/20"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-kilifi-chocolate-soft mb-1.5">
              Password
            </label>
            <PasswordInput
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-xl bg-kilifi-pink py-3 text-sm font-semibold text-white shadow-md hover:bg-kilifi-pink-dark transition disabled:opacity-60"
          >
            {submitting ? 'Signing in...' : 'Open POS Terminal'}
          </button>

          <div className="text-center pt-1">
            <Link
              to="/forgot-password"
              className="text-xs font-medium text-kilifi-pink hover:underline"
            >
              Forgot Password?
            </Link>
          </div>
        </form>

        {verificationRequired && (
          <form
            onSubmit={handleResendVerification}
            className="mt-5 rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-3"
          >
            <div className="text-xs font-semibold text-amber-900">
              Email Verification Required
            </div>
            <p className="text-xs text-amber-800">
              Your administrator email address must be verified before signing in to protected POS
              functions. Request a fresh verification link below:
            </p>
            <div className="relative">
              <Mail className="absolute left-3 top-2.5 h-4 w-4 text-kilifi-chocolate-soft" />
              <input
                type="email"
                required
                value={resendEmail}
                onChange={(e) => setResendEmail(e.target.value)}
                placeholder="admin@icecreamshopkilifi.co.ke"
                className="w-full rounded-xl border border-amber-300 bg-white pl-9 pr-3 py-2 text-xs focus:border-kilifi-pink focus:outline-none"
              />
            </div>
            {resendError && <div className="text-xs text-red-700">{resendError}</div>}
            {resendNotice && <div className="text-xs text-emerald-800">{resendNotice}</div>}
            <button
              type="submit"
              disabled={resending}
              className="w-full rounded-xl bg-kilifi-chocolate py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-60"
            >
              {resending ? 'Sending...' : 'Resend Verification Email'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
