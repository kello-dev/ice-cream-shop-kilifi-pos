import { AlertTriangle, RefreshCw } from 'lucide-react';

export const STALE_CACHE_WARNING =
  'Showing recently cached information. Prices and availability may have changed. Please confirm before ordering.';

export function StaleMenuBanner({
  isStaleFallback,
  error,
  onRetry,
}: {
  isStaleFallback: boolean;
  error: string | null;
  onRetry?: () => void;
}) {
  if (isStaleFallback) {
    return (
      <div
        role="status"
        className="rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
          <span>{STALE_CACHE_WARNING}</span>
        </div>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white border border-amber-300 text-xs font-semibold hover:bg-amber-100"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </button>
        )}
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        className="rounded-2xl border border-kilifi-pink/30 bg-kilifi-pink-light/40 px-4 py-3 text-sm text-kilifi-chocolate flex flex-wrap items-center justify-between gap-3"
      >
        <span>{error}</span>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white border border-kilifi-cream-border text-xs font-semibold hover:bg-kilifi-cream-warm"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Try again
          </button>
        )}
      </div>
    );
  }

  return null;
}
