import { describe, expect, it } from 'vitest';
import {
  createSyncLogsLoader,
  resolveSyncLogStatusMessage,
  type SyncLogEntry,
} from '../../../client/src/utils/syncLogStatus.js';

describe('Terminal Sync Logs Status & Stale-Safe Loader', () => {
  it('distinguishes all four empty states and active logs + pending queue', () => {
    // A. IndexedDB unavailable
    const idbErr = resolveSyncLogStatusMessage({
      syncLogsError: true,
      syncLogsCount: 0,
      totalPendingCount: 0,
      lastSuccessfulSyncAt: null,
    });
    expect(idbErr.kind).toBe('IDB_UNAVAILABLE');
    expect(idbErr.message).toBe(
      'Sync history unavailable on this browser/terminal. Check local storage access.'
    );

    // B. Pending offline transactions queued (no log entries yet)
    const pendingOnly = resolveSyncLogStatusMessage({
      syncLogsError: false,
      syncLogsCount: 0,
      totalPendingCount: 3,
      lastSuccessfulSyncAt: null,
    });
    expect(pendingOnly.kind).toBe('PENDING_QUEUE');
    expect(pendingOnly.message).toBe(
      '3 pending offline transaction(s) queued — awaiting synchronisation.'
    );

    // C. Empty history and no pending items (never recorded)
    const neverRecorded = resolveSyncLogStatusMessage({
      syncLogsError: false,
      syncLogsCount: 0,
      totalPendingCount: 0,
      lastSuccessfulSyncAt: null,
    });
    expect(neverRecorded.kind).toBe('NEVER_RECORDED');
    expect(neverRecorded.message).toBe(
      'No offline sync events recorded on this terminal yet. Normal online transactions do not appear here.'
    );

    // D. Previously synchronised, nothing pending (e.g. after sync cleared queue)
    const syncedNoLogs = resolveSyncLogStatusMessage({
      syncLogsError: false,
      syncLogsCount: 0,
      totalPendingCount: 0,
      lastSuccessfulSyncAt: '2026-12-02T12:00:00.000Z',
    });
    expect(syncedNoLogs.kind).toBe('SYNCED_NO_LOGS');
    expect(syncedNoLogs.message).toBe(
      'All queued offline transactions have been synchronised. No pending transactions.'
    );

    // E. Has logs + pending items queued
    const hasLogsAndPending = resolveSyncLogStatusMessage({
      syncLogsError: false,
      syncLogsCount: 2,
      totalPendingCount: 1,
      lastSuccessfulSyncAt: '2026-12-02T12:00:00.000Z',
    });
    expect(hasLogsAndPending.kind).toBe('HAS_LOGS');
    expect(hasLogsAndPending.message).toBe(
      '1 pending offline transaction(s) queued — awaiting synchronisation.'
    );
  });

  it('handles IndexedDB read failures, refresh after sync, pending queue changes, and stale async responses', async () => {
    // 1. IndexedDB failure
    const failingLoader = createSyncLogsLoader(async () => {
      throw new Error('IndexedDB blocked');
    });
    const failRes = await failingLoader();
    expect(failRes.error).toBe(true);
    expect(failRes.logs).toEqual([]);
    expect(failRes.stale).toBe(false);

    // 2. Refresh after sync & pending queue changes
    let serverLogs: SyncLogEntry[] = [];
    const loader = createSyncLogsLoader(async () => serverLogs);

    const beforeSync = await loader();
    expect(beforeSync.error).toBe(false);
    expect(beforeSync.logs).toHaveLength(0);

    // Simulate sync completing and adding a log entry
    serverLogs = [
      {
        id: 1,
        timestamp: '2026-12-02T12:05:00.000Z',
        status: 'SUCCESS',
        message: 'KLF-OFF-101: SYNCED',
      },
    ];
    const afterSync = await loader();
    expect(afterSync.error).toBe(false);
    expect(afterSync.logs).toHaveLength(1);
    expect(afterSync.logs[0].message).toBe('KLF-OFF-101: SYNCED');

    // 3. Stale async response prevention: first request resolves slower than second request
    let resolveSlow!: (v: SyncLogEntry[]) => void;
    let callCount = 0;
    const raceLoader = createSyncLogsLoader(
      () =>
        new Promise<SyncLogEntry[]>((resolve) => {
          callCount += 1;
          if (callCount === 1) {
            resolveSlow = resolve;
          } else {
            resolve([
              {
                id: 2,
                timestamp: '2026-12-02T12:06:00.000Z',
                status: 'SUCCESS',
                message: 'Newer log',
              },
            ]);
          }
        })
    );

    const slowPromise = raceLoader();
    const fastRes = await raceLoader();
    expect(fastRes.stale).toBe(false);
    expect(fastRes.logs[0].message).toBe('Newer log');

    resolveSlow([
      {
        id: 1,
        timestamp: '2026-12-02T12:00:00.000Z',
        status: 'ERROR',
        message: 'Stale older log',
      },
    ]);
    const slowRes = await slowPromise;
    expect(slowRes.stale).toBe(true);
  });
});
