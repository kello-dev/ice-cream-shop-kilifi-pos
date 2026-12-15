import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getDb, isSqliteDb } from '../db/pool.js';
import { requireAuth, requireRole, signAuthToken, UserRole } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import {
  applySnapshotToLocalDb,
  getHybridDeviceConfig,
  isHybridLocalEnabled,
  isHybridSyncInProgress,
  runHybridSync,
  saveHybridDeviceConfig,
  saveStaffOfflineAuthToken,
} from '../services/hybridSyncService.js';
import { recordAudit } from '../utils/audit.js';
import { hashActivationCode, normalizeActivationCode } from '../utils/activationCodes.js';
import { verifyPassword } from '../utils/password.js';
import {
  assertAcceptanceNetworkAllowed,
  createAcceptanceGuardedFetch,
  isAcceptanceNetworkRestricted,
  validateLoopbackOnlyUrl,
} from '../security/acceptanceNetworkPolicy.js';
import { createSsrfGuardedFetch, validateRemoteCentralUrl } from '../security/remoteUrlPolicy.js';

export const hybridRouter = Router();

function checkDesktopCapability(
  req: { headers: Record<string, any> },
  res: { status: (code: number) => { json: (body: any) => void } }
): boolean {
  const configuredSecret = process.env.KILIFI_DESKTOP_SECRET?.trim() || '';
  if (!configuredSecret) {
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_UNAUTHENTICATED_LOCAL_ENROLL !== 'true') {
      res.status(503).json({
        error: 'Desktop enrollment capability is not configured.',
        code: 'DESKTOP_CAPABILITY_UNCONFIGURED',
      });
      return false;
    }
    return true;
  }

  const provided =
    typeof req.headers['x-kilifi-desktop-secret'] === 'string'
      ? req.headers['x-kilifi-desktop-secret'].trim()
      : '';
  const bufA = Buffer.from(provided, 'utf8');
  const bufB = Buffer.from(configuredSecret, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    res.status(403).json({
      error: 'Enrollment is only permitted from the authorized desktop application.',
      code: 'DESKTOP_CAPABILITY_REQUIRED',
    });
    return false;
  }
  return true;
}

const hybridAuthLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxAttempts: 25,
  keyGenerator: (req) => req.ip || req.socket.remoteAddress || 'loopback',
  message: 'Too many offline login attempts. Please wait 15 minutes and try again.',
});

hybridRouter.get('/status', async (_req, res, next) => {
  try {
    const hybridMode = isHybridLocalEnabled();
    const cfg = await getHybridDeviceConfig().catch(() => null);
    const db = getDb();
    const [outboxStats, userCount] = await Promise.all([
      db
        .query<{ pending: number; failed: number; syncing: number; conflict: number }>(
          `SELECT
             COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending,
             COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed,
             COUNT(*) FILTER (WHERE status = 'SYNCING')::int AS syncing,
             COUNT(*) FILTER (WHERE status = 'CONFLICT')::int AS conflict
           FROM sync_outbox`
        )
        .catch(() => ({ rows: [{ pending: 0, failed: 0, syncing: 0, conflict: 0 }] })),
      db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM users').catch(() => ({ rows: [{ count: 0 }] })),
    ]);

    let effectiveRemoteUrl: string | null =
      cfg?.remoteServerUrl || process.env.REMOTE_SERVER_URL?.trim() || env.remoteServerUrl || null;
    if (isAcceptanceNetworkRestricted() && effectiveRemoteUrl) {
      try {
        effectiveRemoteUrl = validateLoopbackOnlyUrl(effectiveRemoteUrl);
      } catch {
        effectiveRemoteUrl = null;
      }
    }

    res.json({
      hybridMode,
      enrolled: Boolean(cfg && cfg.deviceId && cfg.deviceToken && !cfg.revoked),
      revoked: Boolean(cfg?.revoked),
      deviceId: cfg?.deviceId || process.env.DEVICE_ID?.trim() || env.deviceId || null,
      deviceName: cfg?.deviceName || null,
      terminalCode: cfg?.terminalCode || null,
      remoteServerUrl: effectiveRemoteUrl,
      lastSyncedAt: cfg?.lastSyncedAt || null,
      lastError: cfg?.lastError || null,
      outbox: outboxStats.rows[0],
      hasLocalUsers: (userCount.rows[0]?.count ?? 0) > 0,
      appVersion: process.env.APP_VERSION?.trim() || env.appVersion,
      dbEngine: isSqliteDb(db) ? 'sqlite' : process.env.USE_EMBEDDED_PG === 'true' ? 'pglite' : 'postgres',
      windowsInstallerUrl: process.env.VITE_WINDOWS_INSTALLER_URL?.trim() || null,
    });
  } catch (err) {
    next(err);
  }
});

hybridRouter.get('/update-safety', async (req, res, next) => {
  try {
    if (!checkDesktopCapability(req, res)) return;
    const db = getDb();
    const shiftRes = await db
      .query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM shifts WHERE status = 'OPEN'`
      )
      .catch(() => ({ rows: [{ count: 0 }] }));
    const outboxRes = await db
      .query<{ pending: number; failed: number }>(
        `SELECT
           COUNT(*) FILTER (WHERE status IN ('PENDING', 'SYNCING'))::int AS pending,
           COUNT(*) FILTER (WHERE status IN ('FAILED', 'CONFLICT', 'NEEDS_DISCOUNT_APPROVAL', 'REAUTH_REQUIRED'))::int AS failed
         FROM sync_outbox`
      )
      .catch(() => ({ rows: [{ pending: 0, failed: 0 }] }));

    res.json({
      activeShiftCount: Number(shiftRes.rows[0]?.count ?? 0),
      pendingOutboxCount: Number(outboxRes.rows[0]?.pending ?? 0),
      failedOutboxCount: Number(outboxRes.rows[0]?.failed ?? 0),
      syncInProgress: isHybridSyncInProgress(),
    });
  } catch (err) {
    next(err);
  }
});

const enrollSchema = z.object({
  remoteServerUrl: z.string().url(),
  deviceName: z.string().trim().min(2).max(120),
  terminalCode: z.string().trim().min(2).max(64),
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
});

hybridRouter.post('/enroll', async (req, res, next) => {
  try {
    if (!isHybridLocalEnabled()) {
      res.status(403).json({ error: 'Local device enrollment is only available in Hybrid Desktop mode.' });
      return;
    }
    if (!checkDesktopCapability(req, res)) return;

    const existingCfg = await getHybridDeviceConfig();
    if (existingCfg?.revoked) {
      res.status(403).json({
        error: 'This terminal has been revoked by an administrator. Please contact your shop administrator.',
        code: 'DEVICE_REVOKED',
      });
      return;
    }
    if (existingCfg && existingCfg.deviceId && existingCfg.deviceToken) {
      res.status(409).json({
        error: 'This terminal is already enrolled.',
        code: 'ALREADY_ENROLLED',
      });
      return;
    }

    const parsed = enrollSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid enrollment details' });
      return;
    }

    const { remoteServerUrl, deviceName, terminalCode, username, password } = parsed.data;
    let baseUrl: string;
    try {
      baseUrl = validateRemoteCentralUrl(await assertAcceptanceNetworkAllowed(remoteServerUrl));
    } catch (policyErr: any) {
      res.status(403).json({ error: policyErr?.message || 'Blocked by network security policy.' });
      return;
    }

    const guardedFetch = createAcceptanceGuardedFetch(createSsrfGuardedFetch(fetch));

    // 1. Authenticate Admin against central server
    const loginRes = await guardedFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, terminalId: terminalCode, terminalName: deviceName }),
    });
    const loginData = (await loginRes.json().catch(() => ({}))) as any;
    if (!loginRes.ok || !loginData.token) {
      res.status(loginRes.status || 401).json({ error: loginData.error || 'Central authentication failed.' });
      return;
    }

    // 2. Enroll this device on central server
    const deviceId = existingCfg?.deviceId || process.env.DEVICE_ID?.trim() || crypto.randomUUID();
    const enrollRes = await guardedFetch(`${baseUrl}/api/sync/devices/enroll`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${loginData.token}`,
      },
      body: JSON.stringify({ deviceId, deviceName, terminalCode }),
    });
    const enrollData = (await enrollRes.json().catch(() => ({}))) as any;
    if (!enrollRes.ok || !enrollData.deviceToken) {
      res.status(enrollRes.status || 400).json({ error: enrollData.error || 'Device enrollment failed.' });
      return;
    }

    // 3. Persist device credentials locally in sync_state
    const newCfg = {
      deviceId: enrollData.deviceId,
      deviceName,
      terminalCode,
      deviceToken: enrollData.deviceToken,
      remoteServerUrl: baseUrl,
      enrolledAt: new Date().toISOString(),
      lastSyncedAt: null,
      lastError: null,
      revoked: false,
    };
    await saveHybridDeviceConfig(newCfg);
    if (typeof enrollData.staffOfflineAuthToken === 'string' && typeof enrollData.enrolledByUserId === 'string') {
      await saveStaffOfflineAuthToken(enrollData.enrolledByUserId, enrollData.staffOfflineAuthToken);
    }

    // 4. Pull initial snapshot (catalog, settings, enrolled users)
    const snapRes = await guardedFetch(`${baseUrl}/api/sync/snapshot`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${loginData.token}`,
        'x-device-id': newCfg.deviceId,
        'x-device-token': newCfg.deviceToken,
      },
    });
    if (snapRes.ok) {
      const snapshot = await snapRes.json();
      await applySnapshotToLocalDb(snapshot);
      await saveHybridDeviceConfig({ ...newCfg, lastSyncedAt: new Date().toISOString() });
    }

    res.status(201).json({
      success: true,
      deviceId: newCfg.deviceId,
      deviceName,
      terminalCode,
      remoteServerUrl: baseUrl,
    });
  } catch (err) {
    next(err);
  }
});

const activateSchema = z.object({
  activationCode: z.string().trim().min(8).max(64),
  deviceName: z.string().trim().min(2).max(120).optional(),
  terminalCode: z.string().trim().min(2).max(64).optional(),
  remoteServerUrl: z.string().url().optional(),
});

hybridRouter.post('/activate', hybridAuthLimiter, async (req, res, next) => {
  try {
    if (!isHybridLocalEnabled()) {
      res.status(403).json({ error: 'Terminal activation is only available in Hybrid Desktop mode.' });
      return;
    }
    if (!checkDesktopCapability(req, res)) return;

    const existingCfg = await getHybridDeviceConfig();
    if (existingCfg?.revoked) {
      res.status(403).json({
        error: 'This terminal has been revoked by an administrator. Please contact your shop administrator.',
        code: 'DEVICE_REVOKED',
      });
      return;
    }
    if (existingCfg && existingCfg.deviceId && existingCfg.deviceToken) {
      res.status(409).json({
        error: 'This terminal is already registered. Please sign in with your staff account.',
        code: 'ALREADY_ENROLLED',
      });
      return;
    }

    const parsed = activateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Please check your activation details.' });
      return;
    }

    const normalized = normalizeActivationCode(parsed.data.activationCode);
    if (!normalized) {
      res.status(400).json({
        error: 'Please enter the full 16-character activation code provided by your administrator.',
        code: 'INVALID_ACTIVATION_CODE',
      });
      return;
    }
    const codeHash = hashActivationCode(normalized);

    const rawRemoteUrl = (parsed.data.remoteServerUrl || env.remoteServerUrl || '').trim();
    if (!rawRemoteUrl) {
      res.status(400).json({ error: 'Central POS server URL is not configured.' });
      return;
    }

    let baseUrl: string;
    try {
      baseUrl = validateRemoteCentralUrl(await assertAcceptanceNetworkAllowed(rawRemoteUrl));
    } catch (policyErr: any) {
      res.status(403).json({ error: policyErr?.message || 'Blocked by network security policy.' });
      return;
    }

    const deviceId =
      existingCfg?.deviceId || process.env.DEVICE_ID?.trim() || env.deviceId || crypto.randomUUID();
    const db = getDb();

    const pendingRes = await db.query<{ value: any }>(
      `SELECT value FROM sync_state WHERE key = 'pending_activation_request'`
    );
    const pendingRaw = pendingRes.rows[0]?.value;
    const pending =
      typeof pendingRaw === 'string'
        ? (() => {
            try {
              return JSON.parse(pendingRaw);
            } catch {
              return null;
            }
          })()
        : pendingRaw;

    const activationRequestId =
      pending &&
      pending.codeHash === codeHash &&
      pending.deviceId === deviceId &&
      typeof pending.requestId === 'string' &&
      pending.requestId.length >= 16
        ? pending.requestId
        : crypto.randomBytes(24).toString('hex');

    await db.query(
      `INSERT INTO sync_state (key, value, updated_at)
       VALUES ('pending_activation_request', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [
        JSON.stringify({
          codeHash,
          deviceId,
          requestId: activationRequestId,
          deviceName: parsed.data.deviceName?.trim() || null,
          terminalCode: parsed.data.terminalCode?.trim() || null,
        }),
      ]
    );

    const guardedFetch = createAcceptanceGuardedFetch(createSsrfGuardedFetch(fetch));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let activateRes: Response | null = null;
    try {
      activateRes = await guardedFetch(`${baseUrl}/api/sync/devices/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          activationCode: normalized,
          deviceId,
          activationRequestId,
          deviceName: parsed.data.deviceName?.trim() || undefined,
          terminalCode: parsed.data.terminalCode?.trim() || undefined,
        }),
        signal: controller.signal,
      });
    } catch {
      activateRes = null;
    } finally {
      clearTimeout(timer);
    }

    if (!activateRes) {
      res.status(503).json({
        error: 'Cannot reach the Central POS server right now. Check your internet connection and click Retry.',
        code: 'CENTRAL_UNREACHABLE',
      });
      return;
    }

    const activateData = (await activateRes.json().catch(() => ({}))) as any;
    if (activateRes.status >= 500) {
      res.status(503).json({
        error: activateData?.error || 'The Central POS server is temporarily unavailable. Please retry.',
        code: activateData?.code || 'CENTRAL_SERVER_ERROR',
      });
      return;
    }

    if (!activateRes.ok || !activateData?.deviceToken || !activateData?.deviceId) {
      const terminalCodes = new Set([
        'ACTIVATION_CODE_REVOKED',
        'ACTIVATION_CODE_EXPIRED',
        'ACTIVATION_CODE_USED',
        'DEVICE_REVOKED',
      ]);
      if (terminalCodes.has(String(activateData?.code || ''))) {
        await db.query(`DELETE FROM sync_state WHERE key = 'pending_activation_request'`).catch(() => {});
      }
      res.status(activateRes.status || 400).json({
        error: activateData?.error || 'Terminal activation failed. Please check the code and try again.',
        code: activateData?.code || 'ACTIVATION_FAILED',
      });
      return;
    }

    const newCfg = {
      deviceId: String(activateData.deviceId),
      deviceName: String(activateData.deviceName || parsed.data.deviceName || 'Kilifi POS Desktop'),
      terminalCode: String(activateData.terminalCode || parsed.data.terminalCode || 'COUNTER'),
      deviceToken: String(activateData.deviceToken),
      remoteServerUrl: baseUrl,
      enrolledAt: new Date().toISOString(),
      lastSyncedAt: null as string | null,
      lastError: null as string | null,
      revoked: false,
    };
    await saveHybridDeviceConfig(newCfg);

    const snapRes = await guardedFetch(`${baseUrl}/api/sync/snapshot`, {
      method: 'GET',
      headers: {
        'x-device-id': newCfg.deviceId,
        'x-device-token': newCfg.deviceToken,
      },
    }).catch(() => null);

    let synced = false;
    if (snapRes && snapRes.ok) {
      const snapshot = await snapRes.json();
      await applySnapshotToLocalDb(snapshot);
      await saveHybridDeviceConfig({ ...newCfg, lastSyncedAt: new Date().toISOString() });
      synced = true;
    }

    await db.query(`DELETE FROM sync_state WHERE key = 'pending_activation_request'`).catch(() => {});

    res.status(activateData.recovered ? 200 : 201).json({
      success: true,
      deviceName: newCfg.deviceName,
      terminalCode: newCfg.terminalCode,
      synced,
      recovered: Boolean(activateData.recovered),
    });
  } catch (err) {
    next(err);
  }
});

const offlineLoginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
});

hybridRouter.post('/offline-login', hybridAuthLimiter, async (req, res, next) => {
  try {
    if (!isHybridLocalEnabled()) {
      res.status(403).json({ error: 'Offline local login is only available in Hybrid Desktop mode.' });
      return;
    }

    const parsed = offlineLoginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Username and password are required' });
      return;
    }

    const cfg = await getHybridDeviceConfig();
    if (!cfg || cfg.revoked) {
      res.status(403).json({ error: 'This device is not enrolled or has been revoked.' });
      return;
    }

    const db = getDb();
    const rowRes = await db.query<{
      id: string;
      username: string;
      full_name: string;
      email: string | null;
      email_verified: boolean;
      role: UserRole;
      is_active: boolean;
      token_version: number;
      can_manage_products: boolean;
      can_manage_inventory: boolean;
      can_authorize_discounts: boolean;
      can_manage_recipes: boolean;
      can_manage_suppliers_purchases: boolean;
      can_manage_shifts: boolean;
      offline_verifier_hash: string;
      expires_at: string;
      revoked_at: string | null;
    }>(
      `SELECT u.id, u.username, u.full_name, u.email, u.email_verified, u.role, u.is_active,
              COALESCE(u.token_version, 1) AS token_version,
              u.can_manage_products, u.can_manage_inventory, u.can_authorize_discounts,
              u.can_manage_recipes, u.can_manage_suppliers_purchases, u.can_manage_shifts,
              doe.offline_verifier_hash, doe.expires_at, doe.revoked_at
       FROM users u
       JOIN device_offline_enrollments doe ON doe.user_id = u.id
       WHERE LOWER(u.username) = LOWER($1) AND doe.device_id = $2`,
      [parsed.data.username, cfg.deviceId]
    );

    const user = rowRes.rows[0];
    if (!user || !user.is_active || user.revoked_at) {
      res.status(401).json({ error: 'Invalid credentials or offline access revoked.' });
      return;
    }

    if (new Date(user.expires_at).getTime() <= Date.now()) {
      res.status(401).json({ error: 'Offline credential expired. Please connect to the central server to refresh.' });
      return;
    }

    let parsedVerifier: { alg?: unknown; hash?: unknown; binding?: unknown } | null = null;
    try {
      parsedVerifier = JSON.parse(user.offline_verifier_hash) as {
        alg?: unknown;
        hash?: unknown;
        binding?: unknown;
      };
    } catch {
      parsedVerifier = null;
    }

    const validVerifierShape =
      parsedVerifier &&
      typeof parsedVerifier === 'object' &&
      (parsedVerifier.alg === 'local-scrypt+hmac-v1' || parsedVerifier.alg === 'pghash+hmac-v1') &&
      typeof parsedVerifier.hash === 'string' &&
      /^[0-9a-f]{32}:[0-9a-f]{128}$/i.test(parsedVerifier.hash) &&
      typeof parsedVerifier.binding === 'string' &&
      /^[0-9a-f]{64}$/i.test(parsedVerifier.binding);

    if (!validVerifierShape) {
      await recordAudit({
        actorId: user.id,
        action: 'HYBRID_OFFLINE_LOGIN_FAILED',
        entityType: 'user',
        entityId: user.id,
        details: { username: user.username, reason: 'invalid_verifier_format' },
      }).catch(() => {});
      res.status(401).json({ error: 'Invalid credentials or offline access revoked.' });
      return;
    }

    const verifierHash = parsedVerifier!.hash as string;
    const verifierBinding = parsedVerifier!.binding as string;

    const tokenHash = crypto.createHash('sha256').update(cfg.deviceToken).digest('hex');
    const expectedBinding = crypto
      .createHmac('sha256', tokenHash)
      .update(`${cfg.deviceId}:${user.id}:${verifierHash}`)
      .digest('hex');

    const bindingBufA = Buffer.from(expectedBinding, 'utf8');
    const bindingBufB = Buffer.from(verifierBinding, 'utf8');
    if (bindingBufA.length !== bindingBufB.length || !crypto.timingSafeEqual(bindingBufA, bindingBufB)) {
      res.status(401).json({ error: 'Device-bound credential verification failed.' });
      return;
    }

    const passwordValid = await verifyPassword(parsed.data.password, verifierHash);
    if (!passwordValid) {
      await recordAudit({
        actorId: user.id,
        action: 'HYBRID_OFFLINE_LOGIN_FAILED',
        entityType: 'user',
        entityId: user.id,
        details: { username: user.username },
      }).catch(() => {});
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }

    const token = signAuthToken({
      id: user.id,
      role: user.role,
      token_version: user.token_version,
    });

    await recordAudit({
      actorId: user.id,
      action: 'HYBRID_OFFLINE_LOGIN_SUCCESS',
      entityType: 'user',
      entityId: user.id,
      details: { deviceId: cfg.deviceId },
    }).catch(() => {});

    res.json({
      token,
      offlineMode: true,
      user: {
        id: user.id,
        username: user.username,
        full_name: user.full_name,
        email: user.email,
        email_verified: user.email_verified,
        role: user.role,
        can_manage_products: user.can_manage_products,
        can_manage_inventory: user.can_manage_inventory,
        can_authorize_discounts: user.can_authorize_discounts,
        can_manage_recipes: user.can_manage_recipes,
        can_manage_suppliers_purchases: user.can_manage_suppliers_purchases,
        can_manage_shifts: user.can_manage_shifts,
      },
    });
  } catch (err) {
    next(err);
  }
});

hybridRouter.post('/sync', requireAuth, async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    const result = await runHybridSync(fetch, token);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

hybridRouter.get('/outbox', requireAuth, requireRole('ADMIN', 'MANAGER'), async (_req, res, next) => {
  try {
    const rows = await getDb().query(
      `SELECT id, entity_type, client_tx_id, status, attempts, last_error, created_at, synced_at
       FROM sync_outbox
       ORDER BY created_at DESC
       LIMIT 100`
    );
    res.json({ items: rows.rows });
  } catch (err) {
    next(err);
  }
});
