const dns = require('node:dns').promises;

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

function isRenderHost(hostname) {
  const lower = String(hostname || '').toLowerCase();
  return lower === 'onrender.com' || lower.endsWith('.onrender.com');
}

/**
 * Strictly validates that a URL targets ONLY explicit loopback ('127.0.0.1' or 'localhost').
 * Rejects *.onrender.com, public IPs, external domains, credentials, and alternative IPv4/IPv6 loopback encodings.
 */
function validateLoopbackOnlyUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('ACCEPTANCE_NETWORK_BLOCKED: Server URL is required.');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('ACCEPTANCE_NETWORK_BLOCKED: Invalid server URL format.');
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`ACCEPTANCE_NETWORK_BLOCKED: Unsupported protocol "${parsed.protocol}".`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('ACCEPTANCE_NETWORK_BLOCKED: Server URL must not contain embedded credentials.');
  }

  const host = parsed.hostname.toLowerCase();
  if (isRenderHost(host)) {
    throw new Error(
      `ACCEPTANCE_NETWORK_BLOCKED: Production/Render host "${parsed.hostname}" is strictly blocked in acceptance mode.`
    );
  }

  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `ACCEPTANCE_NETWORK_BLOCKED: External/non-loopback host "${parsed.hostname}" is blocked in acceptance mode. Only 127.0.0.1 and localhost are permitted.`
    );
  }

  return trimmed.replace(/\/+$/, '');
}

/**
 * Async DNS-verifying check to guard against hosts-file or DNS-rebinding bypasses on 'localhost'.
 */
async function verifyLoopbackDestination(raw, lookupFn = dns.lookup) {
  const normalized = validateLoopbackOnlyUrl(raw);
  const parsed = new URL(normalized);
  const host = parsed.hostname.toLowerCase();

  if (host === 'localhost') {
    const records = await lookupFn('localhost', { all: true });
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error('ACCEPTANCE_NETWORK_BLOCKED: Unable to resolve localhost.');
    }
    for (const rec of records) {
      if (rec.address !== '127.0.0.1' && rec.address !== '::1') {
        throw new Error(
          `ACCEPTANCE_NETWORK_BLOCKED: localhost resolved to non-loopback address "${rec.address}".`
        );
      }
    }
  }

  return normalized;
}

module.exports = {
  ALLOWED_LOOPBACK_HOSTS,
  isRenderHost,
  validateLoopbackOnlyUrl,
  verifyLoopbackDestination,
};
