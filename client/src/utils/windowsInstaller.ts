export const WINDOWS_APP_VERSION = '1.0.0';
export const WINDOWS_SUPPORTED_PLATFORM = 'Windows 10/11, 64-bit';
export const WINDOWS_INSTALLER_FILENAME = 'Ice Cream Shop Kilifi POS Setup.exe';
export const WINDOWS_INSTALLER_SHA256 =
  'a2e99eb0b85f4aa60ece8130dbe32c2b69b161b34ce8582d8c013da1bf1930cc';

export interface WindowsInstallerState {
  available: boolean;
  url: string | null;
  version: string;
  platform: string;
  sha256: string;
}

/**
 * Resolves the published Windows installer download state from VITE_WINDOWS_INSTALLER_URL.
 * Rejects empty values and local filesystem paths so dev paths are never exposed.
 */
export function resolveWindowsInstallerState(rawUrl?: string | null): WindowsInstallerState {
  const trimmed = (rawUrl || '').trim();
  let validUrl: string | null = null;

  if (trimmed) {
    if (trimmed.startsWith('/')) {
      validUrl = trimmed;
    } else {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && parsed.hostname === 'localhost')) {
          validUrl = parsed.toString();
        }
      } catch {
        validUrl = null;
      }
    }
  }

  return {
    available: Boolean(validUrl),
    url: validUrl,
    version: WINDOWS_APP_VERSION,
    platform: WINDOWS_SUPPORTED_PLATFORM,
    sha256: WINDOWS_INSTALLER_SHA256,
  };
}
