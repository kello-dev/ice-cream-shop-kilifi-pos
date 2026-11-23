import React from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import {
  BarChart3,
  BookOpen,
  Clock,
  IceCream,
  LogOut,
  Package,
  Receipt,
  RefreshCw,
  Settings,
  ShoppingBag,
  Truck,
  Users,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { BrandLogo } from './BrandLogo';
import { getTerminalId } from '../api/client';

export function Layout({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  const { isOnline, pendingSales, syncing, syncNow } = useSync();
  const navigate = useNavigate();

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  const navItems = [
    { to: '/', label: 'POS Terminal', icon: ShoppingBag, show: true },
    { to: '/shifts', label: 'Shifts', icon: Clock, show: true },
    { to: '/transactions', label: 'Transactions', icon: Receipt, show: true },
    {
      to: '/reports',
      label: 'Reports',
      icon: BarChart3,
      show: user?.role === 'ADMIN' || user?.role === 'MANAGER',
    },
    {
      to: '/catalog',
      label: 'Menu',
      icon: IceCream,
      show:
        user?.role === 'ADMIN' ||
        (user?.role === 'MANAGER' && (user.can_manage_products || user.can_manage_inventory)),
    },
    {
      to: '/recipes',
      label: 'Recipes',
      icon: BookOpen,
      show: user?.role === 'ADMIN' || (user?.role === 'MANAGER' && user.can_manage_recipes),
    },
    {
      to: '/ingredients',
      label: 'Ingredients',
      icon: Package,
      show: user?.role === 'ADMIN' || (user?.role === 'MANAGER' && user.can_manage_inventory),
    },
    {
      to: '/purchases',
      label: 'Purchases',
      icon: Truck,
      show:
        user?.role === 'ADMIN' ||
        (user?.role === 'MANAGER' && user.can_manage_suppliers_purchases),
    },
    {
      to: '/users',
      label: 'Users',
      icon: Users,
      show: user?.role === 'ADMIN' || user?.role === 'MANAGER',
    },
    {
      to: '/settings',
      label: 'Settings',
      icon: Settings,
      show: user?.role === 'ADMIN',
    },
  ].filter((item) => item.show);

  return (
    <div className="min-h-screen flex flex-col bg-kilifi-cream text-kilifi-chocolate">
      <header className="no-print sticky top-0 z-30 border-b border-kilifi-cream-border bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-4 py-2.5">
          <BrandLogo compact />

          <nav className="flex flex-wrap items-center gap-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.to === '/'}
                  className={({ isActive }) =>
                    `inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium transition ${
                      isActive
                        ? 'bg-kilifi-pink text-white shadow-sm'
                        : 'text-kilifi-chocolate hover:bg-kilifi-pink-light/60'
                    }`
                  }
                >
                  <Icon className="h-4 w-4" />
                  <span className="hidden sm:inline">{item.label}</span>
                </NavLink>
              );
            })}
          </nav>

          <div className="flex items-center gap-2.5">
            <div
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${
                isOnline
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  : 'bg-amber-50 text-amber-800 border border-amber-200'
              }`}
            >
              {isOnline ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
              {isOnline ? 'Online' : 'Offline Mode'}
            </div>

            {pendingSales.length > 0 && (
              <button
                onClick={syncNow}
                disabled={!isOnline || syncing}
                className="inline-flex items-center gap-1.5 rounded-full bg-kilifi-pink-light px-3 py-1 text-xs font-semibold text-kilifi-pink hover:bg-kilifi-pink hover:text-white transition disabled:opacity-50"
                title="Pending offline transactions awaiting cloud sync"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
                {pendingSales.length} Pending Sync
              </button>
            )}

            <div className="hidden md:flex flex-col items-end text-xs leading-tight">
              <span className="font-semibold text-kilifi-chocolate">{user?.full_name}</span>
              <span className="text-[11px] text-kilifi-chocolate-soft">
                {user?.role} • {getTerminalId()}
              </span>
            </div>

            <button
              onClick={handleLogout}
              className="inline-flex items-center gap-1 rounded-xl border border-kilifi-cream-border px-2.5 py-1.5 text-xs font-medium text-kilifi-chocolate hover:bg-kilifi-cream-warm"
              title="Sign out"
            >
              <LogOut className="h-4 w-4" />
              <span className="hidden lg:inline">Logout</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1440px] flex-1 p-4 md:p-6">{children}</main>
    </div>
  );
}
