import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { isPosTransactionBusy, setPendingAppUpdate } from '../utils/desktopUpdater';
import { clearPosShellCachesAndUnregisterSw, isChunkLoadError } from '../utils/lazyWithRetry';

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'An unexpected rendering error occurred.',
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[POS ErrorBoundary] Uncaught UI error:', error?.message || error, info?.componentStack);
  }

  handleRetry = (): void => {
    this.setState({ hasError: false, errorMessage: '' });
  };

  handleReload = async (): Promise<void> => {
    if (isPosTransactionBusy()) {
      setPendingAppUpdate(true);
      this.setState({ hasError: false, errorMessage: '' });
      return;
    }
    if (isChunkLoadError(this.state.errorMessage)) {
      await clearPosShellCachesAndUnregisterSw();
    }
    window.location.reload();
  };

  handleResetCacheAndReload = async (): Promise<void> => {
    if (isPosTransactionBusy()) {
      setPendingAppUpdate(true);
      this.setState({ hasError: false, errorMessage: '' });
      return;
    }
    await clearPosShellCachesAndUnregisterSw();
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      const chunkError = isChunkLoadError(this.state.errorMessage);
      const txBusy = isPosTransactionBusy();
      return (
        <div className="min-h-screen flex items-center justify-center bg-kilifi-cream p-6">
          <div className="max-w-md w-full rounded-3xl border border-kilifi-cream-border bg-white p-6 shadow-md text-center space-y-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-red-50 text-red-600">
              <AlertTriangle className="h-6 w-6" />
            </div>
            <h1 className="text-lg font-bold text-kilifi-chocolate">
              {chunkError ? 'App Update Available' : 'Something went wrong'}
            </h1>
            {txBusy && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 text-left">
                <strong>Active Transaction Protected:</strong> Refresh is deferred until your current cart or payment finishes. Your cart and offline queue remain safe.
              </div>
            )}
            <p className="text-sm text-kilifi-chocolate-soft">
              {chunkError
                ? txBusy
                  ? 'A newer version of Ice Cream Shop Kilifi POS was deployed. Return to your transaction to finish it first, then refresh.'
                  : 'A newer version of Ice Cream Shop Kilifi POS was deployed, or the page module could not be reached. Click Reload App to refresh.'
                : this.state.errorMessage}
            </p>
            {chunkError && (
              <p className="text-[11px] text-kilifi-chocolate-soft/75 break-all">
                {this.state.errorMessage}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
              <button
                type="button"
                onClick={this.handleRetry}
                className="inline-flex items-center gap-2 rounded-xl border border-kilifi-cream-border bg-kilifi-cream-warm px-4 py-2 text-sm font-semibold text-kilifi-chocolate hover:bg-kilifi-cream transition"
              >
                Try Again
              </button>
              <button
                type="button"
                onClick={this.handleReload}
                className="inline-flex items-center gap-2 rounded-xl bg-kilifi-pink px-4 py-2 text-sm font-semibold text-white hover:bg-kilifi-pink-dark transition"
              >
                <RefreshCw className="h-4 w-4" />
                Reload App
              </button>
              <button
                type="button"
                onClick={this.handleResetCacheAndReload}
                className="inline-flex items-center gap-2 rounded-xl border border-kilifi-cream-border bg-white px-4 py-2 text-xs font-semibold text-kilifi-chocolate-soft hover:bg-kilifi-cream-warm transition"
              >
                Reset App Cache &amp; Reload
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
