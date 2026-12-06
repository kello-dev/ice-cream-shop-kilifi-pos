import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  resolveWindowsInstallerState,
  WINDOWS_APP_VERSION,
  WINDOWS_INSTALLER_SHA256,
  WINDOWS_SUPPORTED_PLATFORM,
} from '../../../client/src/utils/windowsInstaller.js';

describe('Windows Installer Downloads & Installation UI', () => {
  it('resolves valid published HTTPS release URLs and rejects missing or local paths', () => {
    const pubUrl =
      'https://github.com/kello-dev/ice-cream-shop-kilifi-pos/releases/download/v1.0.0/Ice.Cream.Shop.Kilifi.POS.Setup.exe';
    const valid = resolveWindowsInstallerState(pubUrl);
    expect(valid.available).toBe(true);
    expect(valid.url).toBe(pubUrl);
    expect(valid.version).toBe('1.0.0');
    expect(valid.platform).toBe('Windows 10/11, 64-bit');
    expect(valid.sha256).toBe(WINDOWS_INSTALLER_SHA256);

    expect(resolveWindowsInstallerState(undefined).available).toBe(false);
    expect(resolveWindowsInstallerState('').available).toBe(false);
    expect(resolveWindowsInstallerState('C:\\Users\\Bonnie\\Desktop\\Pos\\desktop\\dist\\setup.exe').available).toBe(
      false
    );
    expect(resolveWindowsInstallerState('file:///C:/setup.exe').available).toBe(false);
  });

  it('validates SHA-256 format and matches local release SHA256SUMS.txt when present', () => {
    expect(WINDOWS_INSTALLER_SHA256).toMatch(/^[a-f0-9]{64}$/);
    const sumsPath = path.resolve(
      __dirname,
      '../../../Ice-Cream-Shop-Kilifi-Hybrid-Windows-Release/SHA256SUMS.txt'
    );
    if (fs.existsSync(sumsPath)) {
      const sumsContent = fs.readFileSync(sumsPath, 'utf8');
      expect(sumsContent).toContain(`${WINDOWS_INSTALLER_SHA256}  Ice Cream Shop Kilifi POS Setup.exe`);
    }
  });

  it('renders hybrid Windows installation card without local dev paths and retains Android PWA card', () => {
    const settingsSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../client/src/pages/SettingsPage.tsx'),
      'utf8'
    );
    expect(settingsSrc).toContain('Download Windows Installer');
    expect(settingsSrc).toContain('Windows installer temporarily unavailable');
    expect(settingsSrc).toContain('windowsInstaller.platform');
    expect(settingsSrc).toContain('windowsInstaller.version');
    expect(settingsSrc).toContain('windowsInstaller.sha256');
    expect(settingsSrc).not.toContain('Installer Not Yet Published');
    expect(settingsSrc).not.toContain('desktop/dist/');
    expect(settingsSrc).toContain('Complete the first-run device enrollment and central-server connection process');
    expect(settingsSrc).toContain('Installable Progressive Web App (no separate APK required)');

    // Verify compiled Vite bundle includes actual platform, version, and SHA-256
    const assetsDir = path.resolve(__dirname, '../../../client/dist/assets');
    const settingsBundle = fs
      .readdirSync(assetsDir)
      .find((f) => f.startsWith('SettingsPage-') && f.endsWith('.js'));
    expect(settingsBundle).toBeTruthy();
    const bundleSrc = fs.readFileSync(path.join(assetsDir, settingsBundle!), 'utf8');
    expect(bundleSrc).toContain(WINDOWS_SUPPORTED_PLATFORM);
    expect(bundleSrc).toContain(WINDOWS_APP_VERSION);
    expect(bundleSrc).toContain(WINDOWS_INSTALLER_SHA256);
    expect(bundleSrc).toContain('Download Windows Installer');
  });
});
