const path = require('node:path');
const { fileURLToPath } = require('node:url');

const LOCAL_DEV_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const TRUSTED_LOCAL_FILES = new Set(['setup.html', 'offline.html', 'loading.html']);

/**
 * Validates and normalizes a POS server URL.
 * Requires HTTPS for non-localhost origins; allows HTTP only for local development hosts.
 */
function validateServerUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('Server URL is required.');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid server URL format.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Server URL must not contain embedded credentials.');
  }

  const host = parsed.hostname.toLowerCase();
  const isLocalHost = LOCAL_DEV_HOSTS.has(host);

  if (parsed.protocol === 'https:') {
    return trimmed.replace(/\/+$/, '');
  }

  if (parsed.protocol === 'http:' && isLocalHost) {
    return trimmed.replace(/\/+$/, '');
  }

  if (parsed.protocol === 'http:') {
    throw new Error('HTTPS is required for non-localhost POS server URLs.');
  }

  throw new Error('Invalid server URL. Must use https:// (or http:// for localhost).');
}

function isTrustedLocalFileUrl(rawUrl, desktopDir) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'file:') return false;
    const filePath = path.resolve(fileURLToPath(parsed));
    const resolvedDir = path.resolve(desktopDir);
    const rel = path.relative(resolvedDir, filePath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return false;
    }
    return TRUSTED_LOCAL_FILES.has(rel);
  } catch {
    return false;
  }
}

/**
 * Validates that an IPC invocation originates from a trusted frame.
 */
function assertTrustedIpcSender(event, options = {}) {
  const { desktopDir, configuredServerUrl = '', allowConfiguredOrigin = false, mainWebContents = null } = options;

  if (!event || !event.senderFrame || typeof event.senderFrame.url !== 'string') {
    throw new Error('Unauthorized IPC sender: missing sender frame.');
  }

  if (mainWebContents) {
    if (event.sender !== mainWebContents) {
      throw new Error('Unauthorized IPC sender: unexpected webContents.');
    }
    if (mainWebContents.mainFrame && event.senderFrame !== mainWebContents.mainFrame) {
      throw new Error('Unauthorized IPC sender: non-main frame rejected.');
    }
  }

  const frameUrl = event.senderFrame.url;

  if (desktopDir && isTrustedLocalFileUrl(frameUrl, desktopDir)) {
    return;
  }

  if (allowConfiguredOrigin && configuredServerUrl) {
    try {
      const allowedOrigin = new URL(validateServerUrl(configuredServerUrl)).origin;
      const frameOrigin = new URL(frameUrl).origin;
      if (frameOrigin === allowedOrigin) {
        return;
      }
    } catch {
      // fall through to rejection
    }
  }

  throw new Error(`Unauthorized IPC sender frame: ${frameUrl}`);
}

/**
 * Installs a fail-closed permission policy on the Electron session so unneeded
 * renderer permission requests (camera, microphone, geolocation, notifications, etc.)
 * are denied by default.
 */
function installSessionPermissionPolicy(targetSession) {
  if (!targetSession) return;
  if (typeof targetSession.setPermissionRequestHandler === 'function') {
    targetSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      if (typeof callback === 'function') {
        callback(false);
      }
    });
  }
  if (typeof targetSession.setPermissionCheckHandler === 'function') {
    targetSession.setPermissionCheckHandler(() => false);
  }
}

module.exports = {
  validateServerUrl,
  isTrustedLocalFileUrl,
  assertTrustedIpcSender,
  installSessionPermissionPolicy,
};
