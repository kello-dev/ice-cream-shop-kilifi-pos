import React, { Suspense, useEffect } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { SyncProvider } from './context/SyncContext';
import { Layout } from './components/Layout';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LoginPage } from './pages/LoginPage';
import { lazyWithRetry } from './utils/lazyWithRetry';
import { checkForNewVersionAndReloadIfSafe } from './utils/versionCheck';
import { UserRole } from './types';

const TerminalActivationPage = lazyWithRetry('TerminalActivationPage', () =>
  import('./pages/TerminalActivationPage').then((m) => ({ default: m.TerminalActivationPage }))
);
const PosPage = lazyWithRetry('PosPage', () =>
  import('./pages/PosPage').then((m) => ({ default: m.PosPage }))
);
const VerifyEmailPage = lazyWithRetry('VerifyEmailPage', () =>
  import('./pages/VerifyEmailPage').then((m) => ({ default: m.VerifyEmailPage }))
);
const ForgotPasswordPage = lazyWithRetry('ForgotPasswordPage', () =>
  import('./pages/ForgotPasswordPage').then((m) => ({ default: m.ForgotPasswordPage }))
);
const ResetPasswordPage = lazyWithRetry('ResetPasswordPage', () =>
  import('./pages/ResetPasswordPage').then((m) => ({ default: m.ResetPasswordPage }))
);
const TransactionsPage = lazyWithRetry('TransactionsPage', () =>
  import('./pages/TransactionsPage').then((m) => ({ default: m.TransactionsPage }))
);
const ReportsPage = lazyWithRetry('ReportsPage', () =>
  import('./pages/ReportsPage').then((m) => ({ default: m.ReportsPage }))
);
const CatalogPage = lazyWithRetry('CatalogPage', () =>
  import('./pages/CatalogPage').then((m) => ({ default: m.CatalogPage }))
);
const UsersPage = lazyWithRetry('UsersPage', () =>
  import('./pages/UsersPage').then((m) => ({ default: m.UsersPage }))
);
const SettingsPage = lazyWithRetry('SettingsPage', () =>
  import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage }))
);
const IngredientsPage = lazyWithRetry('IngredientsPage', () =>
  import('./pages/IngredientsPage').then((m) => ({ default: m.IngredientsPage }))
);
const RecipesPage = lazyWithRetry('RecipesPage', () =>
  import('./pages/RecipesPage').then((m) => ({ default: m.RecipesPage }))
);
const PurchasesPage = lazyWithRetry('PurchasesPage', () =>
  import('./pages/PurchasesPage').then((m) => ({ default: m.PurchasesPage }))
);
const ShiftsPage = lazyWithRetry('ShiftsPage', () =>
  import('./pages/ShiftsPage').then((m) => ({ default: m.ShiftsPage }))
);
const ExpendituresPage = lazyWithRetry('ExpendituresPage', () =>
  import('./pages/ExpendituresPage').then((m) => ({ default: m.ExpendituresPage }))
);

function ProtectedRoute({
  children,
  roles,
}: {
  children: React.ReactNode;
  roles?: UserRole[];
}) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-kilifi-chocolate-soft">
        Loading Ice Cream Shop Kilifi POS...
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace />;
  if (user.role === 'ADMIN' && user.email && user.email_verified === false) {
    return <Navigate to="/verify-email?pending=1" replace />;
  }
  if (roles && !roles.includes(user.role)) return <Navigate to="/" replace />;
  return <Layout>{children}</Layout>;
}

function RouteVersionWatcher() {
  const { pathname } = useLocation();
  useEffect(() => {
    void checkForNewVersionAndReloadIfSafe(false);
  }, [pathname]);
  return null;
}

export function App() {
  return (
    <AuthProvider>
      <SyncProvider>
        <BrowserRouter>
          <RouteVersionWatcher />
          <ErrorBoundary>
            <Suspense
              fallback={
                <div className="min-h-screen flex items-center justify-center text-sm text-kilifi-chocolate-soft">
                  Loading Ice Cream Shop Kilifi POS...
                </div>
              }
            >
              <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/activate" element={<TerminalActivationPage />} />
            <Route path="/verify-email" element={<VerifyEmailPage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
            <Route
              path="/"
              element={
                <ProtectedRoute>
                  <PosPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/transactions"
              element={
                <ProtectedRoute>
                  <TransactionsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/expenditures"
              element={
                <ProtectedRoute>
                  <ExpendituresPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/shifts"
              element={
                <ProtectedRoute>
                  <ShiftsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/recipes"
              element={
                <ProtectedRoute roles={['ADMIN', 'MANAGER']}>
                  <RecipesPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/ingredients"
              element={
                <ProtectedRoute roles={['ADMIN', 'MANAGER']}>
                  <IngredientsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/purchases"
              element={
                <ProtectedRoute roles={['ADMIN', 'MANAGER']}>
                  <PurchasesPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/reports"
              element={
                <ProtectedRoute roles={['ADMIN', 'MANAGER', 'CASHIER']}>
                  <ReportsPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/catalog"
              element={
                <ProtectedRoute roles={['ADMIN', 'MANAGER']}>
                  <CatalogPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/users"
              element={
                <ProtectedRoute roles={['ADMIN', 'MANAGER']}>
                  <UsersPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/settings"
              element={
                <ProtectedRoute roles={['ADMIN']}>
                  <SettingsPage />
                </ProtectedRoute>
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </BrowserRouter>
      </SyncProvider>
    </AuthProvider>
  );
}

export default App;
