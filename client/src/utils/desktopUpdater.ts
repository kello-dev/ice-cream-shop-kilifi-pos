export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error'
  | 'unsupported';

export interface DesktopUpdateProgress {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export interface DesktopUpdateState {
  supported: boolean;
  channel: string;
  currentVersion: string;
  status: DesktopUpdateStatus;
  availableVersion: string | null;
  releaseNotes: string;
  releaseDate: string | null;
  progress: DesktopUpdateProgress | null;
  lastCheckedAt: string | null;
  postponedVersion: string | null;
  errorMessage: string | null;
  safetyBlockers: string[];
}

export interface DesktopSafetyState {
  hasActiveShift?: boolean;
  unfinishedCartItems?: number;
  hasUnsavedChanges?: boolean;
  indexedDbPendingCount?: number;
  isSyncing?: boolean;
}

export interface InstallUpdateResult {
  installed: boolean;
  blocked: boolean;
  blockers: string[];
  state: DesktopUpdateState;
}

export interface DesktopUpdaterBridge {
  getUpdateState: () => Promise<DesktopUpdateState>;
  checkForUpdates: (opts?: { manual?: boolean }) => Promise<DesktopUpdateState>;
  downloadUpdate: () => Promise<DesktopUpdateState>;
  postponeUpdate: () => Promise<DesktopUpdateState>;
  installUpdate: (safetyState: DesktopSafetyState) => Promise<InstallUpdateResult>;
  onUpdateStatus: (cb: (state: DesktopUpdateState) => void) => () => void;
}

const ACTIVE_CART_COUNT_KEY = 'kilifi_active_cart_count';

export function setActiveCartItemCount(count: number): void {
  try {
    sessionStorage.setItem(ACTIVE_CART_COUNT_KEY, String(Math.max(0, Math.floor(count))));
  } catch {
    // ignore storage failures
  }
}

export function getActiveCartItemCount(): number {
  try {
    const raw = sessionStorage.getItem(ACTIVE_CART_COUNT_KEY);
    const parsed = Number(raw || 0);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  } catch {
    return 0;
  }
}

export function getDesktopUpdaterBridge(): DesktopUpdaterBridge | null {
  if (typeof window === 'undefined') return null;
  const api = (window as unknown as { kilifiDesktop?: Partial<DesktopUpdaterBridge> }).kilifiDesktop;
  if (
    !api ||
    typeof api.getUpdateState !== 'function' ||
    typeof api.checkForUpdates !== 'function' ||
    typeof api.downloadUpdate !== 'function' ||
    typeof api.postponeUpdate !== 'function' ||
    typeof api.installUpdate !== 'function' ||
    typeof api.onUpdateStatus !== 'function'
  ) {
    return null;
  }
  return api as DesktopUpdaterBridge;
}

export function buildRendererSafetyState(input: {
  hasActiveShift?: boolean;
  hasUnsavedChanges?: boolean;
  indexedDbPendingCount?: number;
  isSyncing?: boolean;
}): DesktopSafetyState {
  return {
    hasActiveShift: Boolean(input.hasActiveShift),
    unfinishedCartItems: getActiveCartItemCount(),
    hasUnsavedChanges: Boolean(input.hasUnsavedChanges),
    indexedDbPendingCount: Number(input.indexedDbPendingCount || 0),
    isSyncing: Boolean(input.isSyncing),
  };
}
