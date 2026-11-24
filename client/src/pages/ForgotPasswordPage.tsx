import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Mail } from 'lucide-react';
import { apiRequest } from '../api/client';
import { BrandLogo } from '../components/BrandLogo';

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');

    const trimmed = email.trim();
    if (!trimmed) {
      setError('Please enter your registered email address.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiRequest<{ message: string }>('/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email: trimmed }),
      });
      setNotice(
        res.message ||
          'If a verified active account exists for that email, a password recovery link has been sent.'
      );
    } catch (err: any) {
      setError(err?.message || 'Unable to process password recovery request.');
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
          <h2 className="text-lg font-semibold text-kilifi-chocolate">Password Recovery</h2>
          <p className="text-xs text-kilifi-chocolate-soft">
            Enter your verified email address to receive a password reset link
          </p>
        </div>

        {error && (
          <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-2.5 text-sm text-red-700">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-2.5 text-sm text-emerald-800">
            {notice}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-kilifi-chocolate-soft mb-1.5">
              Registered Email Address
            </label>
            <div className="relative">
              <Mail className="absolute left-3.5 top-3 h-4 w-4 text-kilifi-chocolate-soft" />
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@icecreamshopkilifi.co.ke"
                className="w-full rounded-xl border border-kilifi-cream-border bg-kilifi-cream pl-10 pr-3 py-2.5 text-sm focus:border-kilifi-pink focus:outline-none focus:ring-2 focus:ring-kilifi-pink/20"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-xl bg-kilifi-pink py-3 text-sm font-semibold text-white shadow-md hover:bg-kilifi-pink-dark transition disabled:opacity-60"
          >
            {submitting ? 'Sending Reset Link...' : 'Send Password Reset Link'}
          </button>
        </form>

        <div className="text-center">
          <Link to="/login" className="text-xs font-medium text-kilifi-pink hover:underline">
            Back to Staff Sign In
          </Link>
        </div>
      </div>
    </div>
  );
}
