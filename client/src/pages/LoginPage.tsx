import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Lock, User as UserIcon } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { BrandLogo } from '../components/BrandLogo';

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await login(username, password);
      navigate('/');
    } catch (err: any) {
      setError(err?.message || 'Sign in failed');
    } finally {
      setSubmitting(false);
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
            <div className="relative">
              <Lock className="absolute left-3.5 top-3 h-4 w-4 text-kilifi-chocolate-soft" />
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full rounded-xl border border-kilifi-cream-border bg-kilifi-cream px-10 py-2.5 text-sm focus:border-kilifi-pink focus:outline-none focus:ring-2 focus:ring-kilifi-pink/20"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-xl bg-kilifi-pink py-3 text-sm font-semibold text-white shadow-md hover:bg-kilifi-pink-dark transition disabled:opacity-60"
          >
            {submitting ? 'Signing in...' : 'Open POS Terminal'}
          </button>
        </form>
      </div>
    </div>
  );
}
