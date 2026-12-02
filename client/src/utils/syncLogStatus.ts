export interface SyncLogEntry {
  id?: number;
  timestamp: string;
  status: 'SUCCESS' | 'CONFLICT' | 'ERROR';
  message: string;
}

export type SyncLogEmptyStateKind =
  | 'IDB_UNAVAILABLE'
  | 'PENDING_QUEUE'
  | 'SYNCED_NO_LOGS'
  | 'NEVER_RECORDED'
  | 'HAS_LOGS';

export interface SyncLogSummaryInput {
  syncLogsError: boolean;
  syncLogsCount: number;
  totalPendingCount: number;
  lastSuccessfulSyncAt: string | null;
}

export function resolveSyncLogStatusMessage(input: SyncLogSummaryInput): {
  kind: SyncLogEmptyStateKind;
  message: string;
} {
  if (input.syncLogsError) {
    return {
      kind: 'IDB_UNAVAILABLE',
      message: 'Sync history unavailable on this browser/terminal. Check local storage access.',
    };
  }
  if (input.syncLogsCount === 0 && input.totalPendingCount > 0) {
    return {
      kind: 'PENDING_QUEUE',
      message: `${input.totalPendingCount} pending offline transaction(s) queued — awaiting synchronisation.`,
    };
  }
  if (input.syncLogsCount > 0) {
    return {
      kind: 'HAS_LOGS',
      message:
        input.totalPendingCount > 0
          ? `${input.totalPendingCount} pending offline transaction(s) queued — awaiting synchronisation.`
          : '',
    };
  }
  if (input.lastSuccessfulSyncAt) {
    return {
      kind: 'SYNCED_NO_LOGS',
      message: 'All queued offline transactions have been synchronised. No pending transactions.',
    };
  }
  return {
    kind: 'NEVER_RECORDED',
    message:
      'No offline sync events recorded on this terminal yet. Normal online transactions do not appear here.',
  };
}

export interface SyncLogLoadResult {
  logs: SyncLogEntry[];
  error: boolean;
  stale: boolean;
}

/**
 * Creates a stale-response-safe loader around getSyncLogs() so older
 * in-flight IndexedDB reads never overwrite newer state.
 */
export function createSyncLogsLoader(fetchLogs: () => Promise<SyncLogEntry[]>) {
  let latestRequestId = 0;

  return async function load(): Promise<SyncLogLoadResult> {
    const requestId = ++latestRequestId;
    try {
      const logs = await fetchLogs();
      return {
        logs: Array.isArray(logs) ? logs : [],
        error: false,
        stale: requestId !== latestRequestId,
      };
    } catch {
      return {
        logs: [],
        error: true,
        stale: requestId !== latestRequestId,
      };
    }
  };
}
