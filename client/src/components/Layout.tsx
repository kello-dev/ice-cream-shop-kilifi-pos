import React, { useState } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  BarChart3,
  Clock,
  IceCream,
  LogOut,
  Receipt,
  RefreshCw,
  Settings,
  ShoppingBag,
  Truck,
  Users,
  Wallet,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { BrandLogo } from './BrandLogo';
import { SyncCentreModal } from './SyncCentreModal';
import { apiRequest, getTerminalId } from '../api/client';
import {
  buildRendererSafetyState,
  DesktopUpdateState,
  getDesktopUpdaterBridge,
} from '../utils/desktopUpdater';

export function Layout({ children }: { children: React.ReactNode }) {
  const { user, authMode, logout } = useAuth();
  const { isOnline, syncState, totalPendingCount, failedCount, lastSuccessfulSyncAt, hybridStatus, syncing } =
    useSync();
  const [showSyncCentre, setShowSyncCentre] = useState(false);
  const [updateState, setUpdateState] = useState<DesktopUpdateState | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const navigate = useNavigate();

  React.useEffect(() => {
    const bridge = getDesktopUpdaterBridge();
    if (!bridge) return;
    let mounted = true;
    bridge.getUpdateState().then((st) => {
      if (mounted) setUpdateState(st);
    }).catch(() => {});
    const unsub = bridge.onUpdateStatus((next) => {
      if (mounted) setUpdateState(next);
    });
    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  const showUpdateBanner = Boolean(
    updateState?.supported &&
      (updateState.status === 'available' ||
        updateState.status === 'downloading' ||
        updateState.status === 'downloaded' ||
        (updateState.safetyBlockers && updateState.safetyBlockers.length > 0)) &&
      (!updateState.availableVersion || updateState.postponedVersion !== updateState.availableVersion)
  );

  const handleBannerInstall = async () => {
    const bridge = getDesktopUpdaterBridge();
    if (!bridge || updateBusy) return;
    setUpdateBusy(true);
    try {
      let hasActiveShift = false;
      try {
        const shiftRes = await apiRequest<{ shift: any | null }>('/shifts/current');
        hasActiveShift = Boolean(shiftRes?.shift);
      } catch {
        // main.cjs enforces shift & outbox safety directly as well
      }
      const res = await bridge.installUpdate(
        buildRendererSafetyState({
          hasActiveShift,
          indexedDbPendingCount: totalPendingCount,
          isSyncing: syncing,
        })
      );
      setUpdateState(res.state);
    } finally {
      setUpdateBusy(false);
    }
  };

  const handleLogout = () => {
    if (totalPendingCount > 0) {
      const confirmed = window.confirm(
        `You have ${totalPendingCount} pending offline transaction(s) queued for sync. Logging out will clear your active session and cart, while preserving the pending offline queue on this device until synced. Continue logging out?`
      );
      if (!confirmed) return;
    }
    logout();
    navigate('/login');
  };

  const navItems = [
    { to: '/', label: 'POS Terminal', icon: ShoppingBag, show: true },
    { to: '/shifts', label: 'Shifts', icon: Clock, show: true },
    { to: '/transactions', label: 'Transactions', icon: Receipt, show: true },
    { to: '/expenditures', label: 'Expenditures', icon: Wallet, show: true },
    { to: '/reports', label: 'Reports', icon: BarChart3, show: true },
    {
      to: '/catalog',
      label: 'Menu',
      icon: IceCream,
      show:
        user?.role === 'ADMIN' ||
        (user?.role === 'MANAGER' && (user.can_manage_products || user.can_manage_inventory)),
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
            <button
              type="button"
              onClick={() => setShowSyncCentre(true)}
              title={
                lastSuccessfulSyncAt
                  ? `Last sync: ${new Date(lastSuccessfulSyncAt).toLocaleString()} — Click to open Sync Centre`
                  : 'Click to open Synchronisation Centre'
              }
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold border transition ${
                syncState === 'SYNC_FAILED'
                  ? 'bg-red-50 text-red-700 border-red-200'
                  : syncState === 'SYNCHRONISING'
                  ? 'bg-sky-50 text-sky-700 border-sky-200'
                  : syncState === 'OFFLINE'
                  ? 'bg-amber-50 text-amber-800 border-amber-200'
                  : syncState === 'PENDING_RECORDS'
                  ? 'bg-kilifi-pink-light text-kilifi-pink border-kilifi-pink/30'
                  : 'bg-emerald-50 text-emerald-700 border-emerald-200'
              }`}
            >
              {syncState === 'SYNCHRONISING' ? (
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              ) : syncState === 'SYNC_FAILED' ? (
                <AlertTriangle className="h-3.5 w-3.5" />
              ) : isOnline ? (
                <Wifi className="h-3.5 w-3.5" />
              ) : (
                <WifiOff className="h-3.5 w-3.5" />
              )}
              <span>
                {syncState === 'SYNCHRONISING'
                  ? 'SYNCHRONISING'
                  : syncState === 'SYNC_FAILED'
                  ? `SYNC FAILED (${failedCount})`
                  : syncState === 'PENDING_RECORDS'
                  ? `PENDING RECORDS (${totalPendingCount})`
                  : syncState === 'OFFLINE'
                  ? totalPendingCount > 0
                    ? `OFFLINE (${totalPendingCount} Pending)`
                    : 'OFFLINE'
                  : 'ONLINE'}
              </span>
            </button>

            <div className="hidden md:flex flex-col items-end text-xs leading-tight">
              <span className="font-semibold text-kilifi-chocolate">{user?.full_name}</span>
              <span className="text-[11px] text-kilifi-chocolate-soft">
                {user?.role} • {hybridStatus?.terminalCode || getTerminalId()}
                {hybridStatus?.hybridMode ? (hybridStatus.enrolled ? ' • Hybrid Desktop' : ' • Unenrolled') : ''}
                {authMode === 'OFFLINE_CACHED' ? ' • Offline Auth' : ''}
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

      {authMode === 'OFFLINE_CACHED' && (
        <div
          role="status"
          className="no-print border-b border-amber-300 bg-amber-50 px-4 py-2 text-center text-xs font-medium text-amber-900"
        >
          Offline Cached Session — Server authorization cannot currently be verified. Privileged actions and queued sync items will be verified by the server when reconnected.
        </div>
      )}

      {showUpdateBanner && updateState && (
        <div
          role="status"
          className="no-print border-b border-kilifi-pink/30 bg-kilifi-pink-light/40 px-4 py-2 text-xs text-kilifi-chocolate"
        >
          <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-2">
            <div className="font-medium">
              {updateState.status === 'available' && (
                <span>
                  POS update <strong>v{updateState.availableVersion}</strong> is available.
                  {updateState.releaseNotes ? ` ${updateState.releaseNotes}` : ''}
                </span>
              )}
              {updateState.status === 'downloading' && (
                <span>
                  Downloading POS update <strong>v{updateState.availableVersion}</strong> ({Math.round(updateState.progress?.percent ?? 0)}%)...
                </span>
              )}
              {updateState.status === 'downloaded' && (
                <span>
                  POS update <strong>v{updateState.availableVersion}</strong> is ready to install.
                  {updateState.safetyBlockers?.length > 0
                    ? ` Blocked: ${updateState.safetyBlockers[0]}`
                    : ''}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {updateState.status === 'available' && (
                <button
                  type="button"
                  disabled={updateBusy}
                  onClick={() => getDesktopUpdaterBridge()?.downloadUpdate()}
                  className="rounded-lg bg-kilifi-pink px-3 py-1 font-semibold text-white hover:bg-kilifi-pink-dark"
                >
                  Download &amp; Install
                </button>
              )}
              {updateState.status === 'downloaded' && (
                <button
                  type="button"
                  disabled={updateBusy}
                  onClick={handleBannerInstall}
                  className="rounded-lg bg-emerald-700 px-3 py-1 font-semibold text-white hover:bg-emerald-800"
                >
                  Restart &amp; Install
                </button>
              )}
              {updateState.status !== 'downloading' && (
                <button
                  type="button"
                  onClick={() => getDesktopUpdaterBridge()?.postponeUpdate()}
                  className="rounded-lg border border-kilifi-cream-border bg-white px-3 py-1 font-semibold text-kilifi-chocolate hover:bg-kilifi-cream"
                >
                  Remind Me Later
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <main className="mx-auto w-full max-w-[1440px] flex-1 p-4 md:p-6">{children}</main>
      {showSyncCentre && <SyncCentreModal onClose={() => setShowSyncCentre(false)} />}
    </div>
  );
}
