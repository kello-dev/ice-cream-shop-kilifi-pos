import React, { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CheckCircle2, Lock } from 'lucide-react';
import { apiRequest } from '../api/client';
import { BrandLogo } from '../components/BrandLogo';

export function ResetPasswordPage() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token')?.trim() || '';

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccess('');

    if (!token) {
      setError('Missing password reset token. Please request a new recovery link.');
      return;
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      setError('Password must be between 8 and 128 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiRequest<{ message: string }>('/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({ token, newPassword }),
      });
      setSuccess(res.message || 'Password updated successfully. You may now sign in.');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err: any) {
      setError(
        err?.message || 'Password recovery link is invalid, expired, or has already been used.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-kilifi-cream via-kilifi-cream-warm to-kilifi-pink-light/60 p-4">
      <div className="w-full max-w-md rounded-3xl bg-white p-8 shadow-xl border border-kilifi-cream-border space-y-5">
        <div className="flex justify-center">
          <BrandLogo />
        </div>

        <div className="text-center space-y-1">
          <h2 className="text-lg font-semibold text-kilifi-chocolate">Set New Password</h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            Choose a strong password (minimum 8 characters)
          </p>
        </div>

        {!token && !success && (
          <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700 space-y-2">
            <p>Missing password reset token. Please request a new recovery link.</p>
            <Link to="/forgot-password" className="inline-block font-semibold underline">
              Request Password Reset
            </Link>
          </div>
        )}

        {error && (
          <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-2.5 text-sm text-red-700">
            {error}
          </div>
        )}

        {success ? (
          <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-4 text-sm text-emerald-800 space-y-3">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0 mt-0.5" />
              <span>{success}</span>
            </div>
            <Link
              to="/login"
              className="block w-full text-center rounded-xl bg-kilifi-pink py-2.5 text-sm font-semibold text-white hover:bg-kilifi-pink-dark transition"
            >
              Return to Sign In
            </Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-kilifi-chocolate-soft mb-1.5">
                New Password
              </label>
              <div className="relative">
                <Lock className="absolute left-3.5 top-3 h-4 w-4 text-kilifi-chocolate-soft" />
                <input
                  type="password"
                  required
                  minLength={8}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Minimum 8 characters"
                  className="w-full rounded-xl border border-kilifi-cream-border bg-kilifi-cream pl-10 pr-3 py-2.5 text-sm focus:border-kilifi-pink focus:outline-none focus:ring-2 focus:ring-kilifi-pink/20"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold uppercase tracking-wider text-kilifi-chocolate-soft mb-1.5">
                Confirm New Password
              </label>
              <div className="relative">
                <Lock className="absolute left-3.5 top-3 h-4 w-4 text-kilifi-chocolate-soft" />
                <input
                  type="password"
                  required
                  minLength={8}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter new password"
                  className="w-full rounded-xl border border-kilifi-cream-border bg-kilifi-cream pl-10 pr-3 py-2.5 text-sm focus:border-kilifi-pink focus:outline-none focus:ring-2 focus:ring-kilifi-pink/20"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={submitting || !token}
              className="w-full rounded-xl bg-kilifi-pink py-3 text-sm font-semibold text-white shadow-md hover:bg-kilifi-pink-dark transition disabled:opacity-60"
            >
              {submitting ? 'Updating Password...' : 'Reset Password'}
            </button>
          </form>
        )}

        <div className="text-center">
          <Link to="/login" className="text-xs font-medium text-kilifi-pink hover:underline">
            Back to Staff Sign In
          </Link>
        </div>
      </div>
    </div>
  );
}
