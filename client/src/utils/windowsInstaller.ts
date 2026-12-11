export const WINDOWS_APP_VERSION = '1.0.0';
export const WINDOWS_SUPPORTED_PLATFORM = 'Windows 10/11, 64-bit';
export const WINDOWS_INSTALLER_FILENAME = 'Ice Cream Shop Kilifi POS Setup.exe';
export const WINDOWS_INSTALLER_SHA256 =
  '3229b3a989167a53f34eca56fcce0aade6a2d5e53937bbf068cd1ef0dedf2f10';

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
    if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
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
