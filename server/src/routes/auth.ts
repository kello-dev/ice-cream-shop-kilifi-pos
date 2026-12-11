import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getDb } from '../db/pool.js';
import { requireAuth, requireRole, signAuthToken, UserRole } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import {
  generateSecureEmailToken,
  hashEmailToken,
  sendTransactionalEmail,
} from '../services/emailService.js';
import { hashPassword, verifyPassword } from '../utils/password.js';
import { recordAudit } from '../utils/audit.js';
import { DISCOUNT_AUTH_TTL_SECONDS, signDiscountAuthToken } from '../utils/discountAuth.js';
import { escapeHtml } from '../utils/validation.js';
import {
  getHybridDeviceConfig,
  isHybridLocalEnabled,
  saveStaffOfflineAuthToken,
} from '../services/hybridSyncService.js';
import { assertAcceptanceNetworkAllowed, createAcceptanceGuardedFetch } from '../security/acceptanceNetworkPolicy.js';
import { createSsrfGuardedFetch, validateRemoteCentralUrl } from '../security/remoteUrlPolicy.js';
import { signOfflineStaffAuthToken } from '../utils/offlineStaffAuth.js';

export const authRouter = Router();

const authIpRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxAttempts: 30,
  keyGenerator: (req) => `ip:${req.ip || req.socket.remoteAddress || 'unknown'}`,
  message: 'Too many authentication attempts from this network. Please wait 15 minutes and try again.',
});

const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxAttempts: 20,
  keyGenerator: (req) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const user = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    return `${ip}:${user}`;
  },
  message: 'Too many authentication attempts. Please wait 15 minutes and try again.',
});

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
  terminalId: z.string().trim().max(64).optional(),
  terminalName: z.string().trim().max(100).optional(),
});

authRouter.post('/login', authIpRateLimiter, authRateLimiter, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Username and password are required' });
      return;
    }

    const { username, password, terminalId, terminalName } = parsed.data;

    if (isHybridLocalEnabled()) {
      const cfg = await getHybridDeviceConfig();
      if (cfg?.revoked) {
        res.status(401).json({
          error: 'Offline enrollment missing, expired, or revoked. Please connect to the central server.',
          code: 'DEVICE_REVOKED',
        });
        return;
      }

      const configuredRemoteUrl = (cfg?.remoteServerUrl || env.remoteServerUrl || '').trim();
      if (configuredRemoteUrl) {
        let baseUrl: string;
        try {
          baseUrl = validateRemoteCentralUrl(await assertAcceptanceNetworkAllowed(configuredRemoteUrl));
        } catch (policyErr: any) {
          res.status(403).json({
            error: policyErr?.message || 'Blocked by network security policy.',
            code: 'ACCEPTANCE_NETWORK_BLOCKED',
          });
          return;
        }

        const guardedFetch = createAcceptanceGuardedFetch(createSsrfGuardedFetch(fetch));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        let centralRes: Response | null = null;
        try {
          const forwardHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
          if (cfg?.deviceId && cfg?.deviceToken && !cfg.revoked) {
            forwardHeaders['x-device-id'] = cfg.deviceId;
            forwardHeaders['x-device-token'] = cfg.deviceToken;
          }
          centralRes = await guardedFetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: forwardHeaders,
            body: JSON.stringify({ username, password, terminalId, terminalName }),
            signal: controller.signal,
          });
        } catch {
          centralRes = null;
        } finally {
          clearTimeout(timer);
        }

        if (!centralRes) {
          res.status(503).json({
            error: 'Central server is unreachable.',
            code: 'CENTRAL_UNREACHABLE',
          });
          return;
        }

        const centralBody = (await centralRes.json().catch(() => ({}))) as any;

        if (centralRes.status === 401 || centralRes.status === 403) {
          await recordAudit({
            actorId: null,
            action: 'USER_LOGIN_FAILED',
            entityType: 'user',
            entityId: null,
            details: { username, reason: 'central_rejected', status: centralRes.status },
            terminalId: terminalId ?? null,
          }).catch(() => {});
          res.status(centralRes.status).json({
            error: centralBody?.error || 'Invalid username or password',
            code: centralBody?.code || 'CENTRAL_AUTH_REJECTED',
            centralRejected: true,
          });
          return;
        }

        if (centralRes.status >= 500) {
          await recordAudit({
            actorId: null,
            action: 'USER_LOGIN_FAILED',
            entityType: 'user',
            entityId: null,
            details: { username, reason: 'central_5xx', status: centralRes.status },
            terminalId: terminalId ?? null,
          }).catch(() => {});
          res.status(503).json({
            error: 'Central authentication server returned a server error. Please retry.',
            code: 'CENTRAL_SERVER_ERROR',
          });
          return;
        }

        if (!centralRes.ok) {
          await recordAudit({
            actorId: null,
            action: 'USER_LOGIN_FAILED',
            entityType: 'user',
            entityId: null,
            details: { username, reason: 'central_rejected', status: centralRes.status },
            terminalId: terminalId ?? null,
          }).catch(() => {});
          res.status(centralRes.status).json({
            error: centralBody?.error || 'Authentication rejected by central server.',
            code: centralBody?.code || 'CENTRAL_AUTH_REJECTED',
            centralRejected: true,
          });
          return;
        }

        if (!centralBody?.user?.id) {
          res.status(502).json({
            error: 'Invalid response from central authentication server.',
            code: 'CENTRAL_INVALID_RESPONSE',
          });
          return;
        }

        {
          const cu = centralBody.user;
          const db = getDb();
          const localHash = await hashPassword(password);
          await db.query(
            `INSERT INTO users (
              id, username, full_name, email, email_verified, password_hash, role, is_active,
              can_manage_products, can_manage_inventory, can_authorize_discounts,
              can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts, token_version
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 1)
            ON CONFLICT (id) DO UPDATE SET
              username = EXCLUDED.username,
              full_name = EXCLUDED.full_name,
              email = EXCLUDED.email,
              email_verified = EXCLUDED.email_verified,
              password_hash = EXCLUDED.password_hash,
              role = EXCLUDED.role,
              is_active = EXCLUDED.is_active,
              can_manage_products = EXCLUDED.can_manage_products,
              can_manage_inventory = EXCLUDED.can_manage_inventory,
              can_authorize_discounts = EXCLUDED.can_authorize_discounts,
              can_manage_recipes = EXCLUDED.can_manage_recipes,
              can_manage_suppliers_purchases = EXCLUDED.can_manage_suppliers_purchases,
              can_manage_shifts = EXCLUDED.can_manage_shifts`,
            [
              cu.id,
              cu.username,
              cu.full_name,
              cu.email ?? null,
              Boolean(cu.email_verified),
              localHash,
              cu.role,
              Boolean(cu.is_active ?? true),
              Boolean(cu.can_manage_products),
              Boolean(cu.can_manage_inventory),
              Boolean(cu.can_authorize_discounts),
              Boolean(cu.can_manage_recipes),
              Boolean(cu.can_manage_suppliers_purchases),
              Boolean(cu.can_manage_shifts),
            ]
          );

          const localTvRes = await db.query<{ token_version: number }>(
            'SELECT COALESCE(token_version, 1) AS token_version FROM users WHERE id = $1',
            [cu.id]
          );
          const localTv = Math.max(Number(localTvRes.rows[0]?.token_version ?? 1), Number(cu.token_version ?? 1));
          if (cu.token_version && Number(cu.token_version) > Number(localTvRes.rows[0]?.token_version ?? 1)) {
            await db.query('UPDATE users SET token_version = $1 WHERE id = $2', [localTv, cu.id]);
          }

          if (cfg?.deviceId && cfg?.deviceToken && !cfg.revoked) {
            const tokenHash = crypto.createHash('sha256').update(cfg.deviceToken).digest('hex');
            const binding = crypto
              .createHmac('sha256', tokenHash)
              .update(`${cfg.deviceId}:${cu.id}:${localHash}`)
              .digest('hex');
            const packedLocalVerifier = JSON.stringify({
              alg: 'local-scrypt+hmac-v1',
              hash: localHash,
              binding,
            });
            const offlineExp =
              typeof centralBody?.offlineExpiresAt === 'string' && centralBody.offlineExpiresAt
                ? new Date(centralBody.offlineExpiresAt)
                : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
            await db.query(
              `INSERT INTO pos_devices (id, device_name, terminal_code, device_token_hash, is_active)
               VALUES ($1, $2, $3, $4, TRUE)
               ON CONFLICT (id) DO NOTHING`,
              [cfg.deviceId, cfg.deviceName || 'Kilifi POS', cfg.terminalCode || 'COUNTER', tokenHash]
            );
            await db.query(
              `INSERT INTO device_offline_enrollments (device_id, user_id, offline_verifier_hash, expires_at, revoked_at)
               VALUES ($1, $2, $3, $4, NULL)
               ON CONFLICT (device_id, user_id) DO UPDATE SET
                 offline_verifier_hash = EXCLUDED.offline_verifier_hash,
                 expires_at = EXCLUDED.expires_at,
                 revoked_at = NULL,
                 updated_at = NOW()`,
              [cfg.deviceId, cu.id, packedLocalVerifier, offlineExp]
            );
          }

          if (terminalId) {
            await db.query(
              `INSERT INTO terminals (terminal_code, name, last_seen_at)
               VALUES ($1, $2, NOW())
               ON CONFLICT (terminal_code) DO UPDATE SET last_seen_at = NOW()`,
              [terminalId, terminalName || `Terminal ${terminalId}`]
            );
          }

          const token = signAuthToken({ id: cu.id, role: cu.role, token_version: localTv });
          if (typeof centralBody?.offlineStaffAuthToken === 'string' && centralBody.offlineStaffAuthToken) {
            await saveStaffOfflineAuthToken(cu.id, centralBody.offlineStaffAuthToken);
          }
          await recordAudit({
            actorId: cu.id,
            action: 'USER_LOGIN',
            entityType: 'user',
            entityId: cu.id,
            details: { authMode: 'ONLINE' },
            terminalId: terminalId ?? null,
          });
          res.json({ token, user: cu, offlineAuth: false, authMode: 'ONLINE' });
          return;
        }
      }
    }

    const result = await getDb().query<{
      id: string;
      username: string;
      full_name: string;
      email: string | null;
      email_verified: boolean;
      token_version: number;
      password_hash: string;
      role: UserRole;
      is_active: boolean;
      can_manage_products: boolean;
      can_manage_inventory: boolean;
      can_authorize_discounts: boolean;
      can_manage_recipes: boolean;
      can_manage_suppliers_purchases: boolean;
      can_manage_shifts: boolean;
    }>(
      `SELECT id, username, full_name, email, email_verified, COALESCE(token_version, 1) AS token_version, password_hash, role, is_active,
              can_manage_products, can_manage_inventory, can_authorize_discounts,
              can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts
       FROM users WHERE LOWER(username) = LOWER($1)`,
      [username]
    );

    const user = result.rows[0];
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      await recordAudit({
        actorId: user?.id ?? null,
        action: 'USER_LOGIN_FAILED',
        entityType: 'user',
        entityId: user?.id ?? null,
        details: { username, reason: 'invalid_credentials' },
        terminalId: terminalId ?? null,
      }).catch(() => {});
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }

    if (!user.is_active) {
      await recordAudit({
        actorId: user.id,
        action: 'USER_LOGIN_FAILED',
        entityType: 'user',
        entityId: user.id,
        details: { username, reason: 'account_deactivated' },
        terminalId: terminalId ?? null,
      }).catch(() => {});
      res.status(403).json({ error: 'Account is deactivated. Contact an administrator.' });
      return;
    }

    if (process.env.HYBRID_LOCAL_MODE === 'true' || env.hybridLocalMode) {
      const cfg = await getHybridDeviceConfig();
      const enrollRes = await getDb().query<{
        device_id: string;
        offline_verifier_hash: string;
        expires_at: string;
        revoked_at: string | null;
      }>(
        `SELECT device_id, offline_verifier_hash, expires_at, revoked_at FROM device_offline_enrollments
         WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1`,
        [user.id]
      );
      const enrollment = enrollRes.rows[0];
      if (!enrollment || enrollment.revoked_at || new Date(enrollment.expires_at).getTime() <= Date.now()) {
        res.status(401).json({
          error: 'Offline enrollment missing, expired, or revoked. Please connect to the central server.',
        });
        return;
      }
      if (cfg?.deviceId && cfg?.deviceToken) {
        const parsedVerifier = (() => {
          try {
            return JSON.parse(enrollment.offline_verifier_hash);
          } catch {
            return null;
          }
        })();
        const tokenHash = crypto.createHash('sha256').update(cfg.deviceToken).digest('hex');
        const expectedBinding =
          parsedVerifier?.hash
            ? crypto
                .createHmac('sha256', tokenHash)
                .update(`${cfg.deviceId}:${user.id}:${parsedVerifier.hash}`)
                .digest('hex')
            : '';
        const bindingValid =
          Boolean(parsedVerifier?.binding) &&
          expectedBinding.length === String(parsedVerifier?.binding || '').length &&
          crypto.timingSafeEqual(
            Buffer.from(expectedBinding, 'utf8'),
            Buffer.from(String(parsedVerifier?.binding || ''), 'utf8')
          );
        if (
          !parsedVerifier ||
          (parsedVerifier.alg !== 'local-scrypt+hmac-v1' && parsedVerifier.alg !== 'pghash+hmac-v1') ||
          !bindingValid
        ) {
          res.status(401).json({
            error: 'Offline credential binding is invalid for this device. Please connect to the central server.',
          });
          return;
        }
      }
    }

    if (terminalId) {
      await getDb().query(
        `INSERT INTO terminals (terminal_code, name, last_seen_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (terminal_code) DO UPDATE SET last_seen_at = NOW()`,
        [terminalId, terminalName || `Terminal ${terminalId}`]
      );
    }

    let offlineStaffAuthToken: string | undefined;
    let offlineExpiresAt: string | undefined;
    if (!isHybridLocalEnabled()) {
      const devId = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].trim() : '';
      const devTok = typeof req.headers['x-device-token'] === 'string' ? req.headers['x-device-token'].trim() : '';
      if (devId && devTok && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(devId)) {
        const devRes = await getDb().query<{ id: string; device_token_hash: string; is_active: boolean; revoked_at: string | null }>(
          'SELECT id, device_token_hash, is_active, revoked_at FROM pos_devices WHERE id = $1',
          [devId]
        );
        const dev = devRes.rows[0];
        const tokHash = crypto.createHash('sha256').update(devTok).digest('hex');
        if (
          dev &&
          dev.is_active &&
          !dev.revoked_at &&
          tokHash.length === dev.device_token_hash.length &&
          crypto.timingSafeEqual(Buffer.from(tokHash, 'utf8'), Buffer.from(dev.device_token_hash, 'utf8'))
        ) {
          const newExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
          offlineExpiresAt = newExpiry.toISOString();
          await getDb().query(
            `UPDATE device_offline_enrollments
             SET expires_at = $3, revoked_at = NULL, updated_at = NOW()
             WHERE device_id = $1 AND user_id = $2`,
            [dev.id, user.id, newExpiry]
          );
          offlineStaffAuthToken = signOfflineStaffAuthToken({
            userId: user.id,
            deviceId: dev.id,
            role: user.role,
            tokenVersion: Number(user.token_version ?? 1),
            expiresAt: newExpiry,
          });
        }
      }
    }

    const token = signAuthToken({ id: user.id, role: user.role, token_version: user.token_version });

    await recordAudit({
      actorId: user.id,
      action: 'USER_LOGIN',
      entityType: 'user',
      entityId: user.id,
      terminalId: terminalId ?? null,
    });

    const { password_hash: _, ...safeUser } = user;
    res.json({
      token,
      user: safeUser,
      ...(offlineStaffAuthToken ? { offlineStaffAuthToken, offlineExpiresAt } : {}),
    });
  } catch (err) {
    next(err);
  }
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

authRouter.post('/logout', requireAuth, async (req, res, next) => {
  try {
    await getDb().query(
      'UPDATE users SET token_version = COALESCE(token_version, 1) + 1, updated_at = NOW() WHERE id = $1',
      [req.user!.id]
    );
    await recordAudit({
      actorId: req.user!.id,
      action: 'USER_LOGOUT',
      entityType: 'user',
      entityId: req.user!.id,
      terminalId: req.terminalId ?? null,
    });
    res.json({ message: 'Signed out' });
  } catch (err) {
    next(err);
  }
});

const authorizeDiscountSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
  targetType: z.enum(['SALE', 'ORDER']),
  clientTxId: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  cashierId: z.string().uuid().optional(),
  maxDiscountAmount: z.number().positive().max(1000000),
});

authRouter.post('/authorize-discount', requireAuth, authRateLimiter, async (req, res, next) => {
  try {
    const parsed = authorizeDiscountSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Authorizer credentials, target type, and discount amount are required' });
      return;
    }

    const { username, password, targetType, clientTxId, orderId, cashierId, maxDiscountAmount } =
      parsed.data;

    if (targetType === 'SALE' && (!clientTxId || orderId)) {
      res.status(400).json({ error: 'SALE discount authorization requires clientTxId and no orderId' });
      return;
    }
    if (targetType === 'ORDER' && (!orderId || clientTxId)) {
      res.status(400).json({ error: 'ORDER discount authorization requires orderId and no clientTxId' });
      return;
    }

    const targetCashierId = cashierId ?? req.user!.id;
    if (targetCashierId !== req.user!.id && req.user!.role === 'CASHIER') {
      res.status(403).json({ error: 'Cashiers cannot request discount approvals for other users' });
      return;
    }

    const db = getDb();
    const targetCashierRes = await db.query<{ id: string; is_active: boolean }>(
      'SELECT id, is_active FROM users WHERE id = $1',
      [targetCashierId]
    );
    const targetCashier = targetCashierRes.rows[0];
    if (!targetCashier || !targetCashier.is_active) {
      await recordAudit({
        actorId: req.user!.id,
        action: 'DISCOUNT_AUTHORIZATION_FAILED',
        entityType: 'user',
        entityId: targetCashierId,
        details: { reason: 'Target cashier inactive or not found', targetType },
        terminalId: req.terminalId,
      });
      res.status(403).json({ error: 'Target cashier account is invalid or inactive' });
      return;
    }

    const result = await db.query<{
      id: string;
      username: string;
      full_name: string;
      password_hash: string;
      role: UserRole;
      is_active: boolean;
      can_authorize_discounts: boolean;
    }>(
      `SELECT id, username, full_name, password_hash, role, is_active, can_authorize_discounts
       FROM users WHERE LOWER(username) = LOWER($1)`,
      [username]
    );

    const authorizer = result.rows[0];
    if (!authorizer || !authorizer.is_active || !(await verifyPassword(password, authorizer.password_hash))) {
      await recordAudit({
        actorId: req.user!.id,
        action: 'DISCOUNT_AUTHORIZATION_FAILED',
        entityType: 'user',
        entityId: authorizer?.id ?? null,
        details: { reason: 'Invalid authorizer credentials', authorizer_username: username, targetType },
        terminalId: req.terminalId,
      });
      res.status(401).json({ error: 'Invalid authorizer credentials' });
      return;
    }

    if (authorizer.role !== 'ADMIN' && !authorizer.can_authorize_discounts) {
      await recordAudit({
        actorId: req.user!.id,
        action: 'DISCOUNT_AUTHORIZATION_FAILED',
        entityType: 'user',
        entityId: authorizer.id,
        details: { reason: 'Authorizer lacks discount permission', authorizer_username: authorizer.username, targetType },
        terminalId: req.terminalId,
      });
      res.status(403).json({ error: 'User is not authorized to approve discounts' });
      return;
    }

    const jti = crypto.randomUUID();
    const roundedMax = Number(maxDiscountAmount.toFixed(2));
    const expiresAt = new Date(Date.now() + DISCOUNT_AUTH_TTL_SECONDS * 1000);

    await db.query(
      `INSERT INTO discount_authorizations (
        jti, target_type, authorizer_id, cashier_id, max_discount_amount,
        bound_client_tx_id, bound_order_id, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, NULL, $7)`,
      [
        jti,
        targetType,
        authorizer.id,
        targetCashier.id,
        roundedMax,
        targetType === 'SALE' ? clientTxId! : null,
        expiresAt.toISOString(),
      ]
    );

    const discountAuthToken = signDiscountAuthToken({
      jti,
      targetType,
      clientTxId: targetType === 'SALE' ? clientTxId! : null,
      orderId: targetType === 'ORDER' ? orderId! : null,
      authorizerId: authorizer.id,
      cashierId: targetCashier.id,
      maxDiscountAmount: roundedMax,
    });

    res.json({
      authorizedBy: {
        id: authorizer.id,
        username: authorizer.username,
        full_name: authorizer.full_name,
        role: authorizer.role,
      },
      discountAuthToken,
      jti,
      expiresAt: expiresAt.toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

const emailActionIpRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxAttempts: 15,
  keyGenerator: (req) => `email-ip:${req.ip || req.socket.remoteAddress || 'unknown'}`,
  message: 'Too many email verification or recovery requests from this network. Please wait 15 minutes and try again.',
});

const emailActionRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxAttempts: 5,
  keyGenerator: (req) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return `${ip}:${email}`;
  },
  message: 'Too many email verification or recovery requests. Please wait 15 minutes and try again.',
});

const tokenVerifySchema = z.object({
  token: z.string().trim().min(16).max(256),
});

authRouter.post('/verify-email', authIpRateLimiter, async (req, res, next) => {
  try {
    const parsed = tokenVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid verification token format' });
      return;
    }

    const tokenHash = hashEmailToken(parsed.data.token);
    const outcome = await getDb().transaction(async (tx) => {
      const tokRes = await tx.query<{
        id: string;
        user_id: string;
        pending_email: string | null;
        expires_at: string;
        used_at: string | null;
      }>(
        `SELECT id, user_id, pending_email, expires_at, used_at
         FROM email_tokens
         WHERE token_hash = $1 AND purpose = 'EMAIL_VERIFICATION'
         FOR UPDATE`,
        [tokenHash]
      );
      const row = tokRes.rows[0];
      if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now()) {
        return { ok: false as const };
      }

      if (row.pending_email) {
        const dup = await tx.query<{ id: string }>(
          'SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id != $2 LIMIT 1',
          [row.pending_email, row.user_id]
        );
        if (dup.rows[0]) {
          return { ok: false as const, conflict: true as const };
        }
      }

      await tx.query('UPDATE email_tokens SET used_at = NOW() WHERE id = $1', [row.id]);
      if (row.pending_email) {
        await tx.query(
          `UPDATE users SET email = $1, email_verified = TRUE, email_verified_at = NOW(), updated_at = NOW()
           WHERE id = $2`,
          [row.pending_email, row.user_id]
        );
      } else {
        await tx.query(
          `UPDATE users SET email_verified = TRUE, email_verified_at = NOW(), updated_at = NOW()
           WHERE id = $1`,
          [row.user_id]
        );
      }

      await recordAudit(
        {
          actorId: row.user_id,
          action: 'EMAIL_VERIFIED',
          entityType: 'user',
          entityId: row.user_id,
          details: row.pending_email ? { email: row.pending_email } : null,
        },
        tx
      );
      return { ok: true as const };
    });

    if (!outcome.ok) {
      if ('conflict' in outcome && outcome.conflict) {
        res.status(409).json({ error: 'That email address is already registered to another account.' });
        return;
      }
      res.status(400).json({ error: 'Verification link is invalid, expired, or has already been used.' });
      return;
    }

    res.json({ message: 'Email verified successfully. You may now access protected POS functions.' });
  } catch (err) {
    next(err);
  }
});

const emailOnlySchema = z.object({
  email: z.string().trim().email().max(160),
});

authRouter.post('/register-email', requireAuth, requireRole('ADMIN'), emailActionRateLimiter, async (req, res, next) => {
  try {
    const parsed = emailOnlySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please enter a valid email address' });
      return;
    }

    const normalizedEmail = parsed.data.email.toLowerCase();
    const dupRes = await getDb().query<{ id: string }>(
      'SELECT id FROM users WHERE LOWER(email) = $1 AND id != $2 LIMIT 1',
      [normalizedEmail, req.user!.id]
    );
    if (dupRes.rows[0]) {
      res.status(409).json({ error: 'This email address is already associated with another account.' });
      return;
    }

    const { rawToken, tokenHash } = generateSecureEmailToken();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await getDb().transaction(async (tx) => {
      await tx.query(
        `UPDATE email_tokens SET used_at = NOW()
         WHERE user_id = $1 AND purpose = 'EMAIL_VERIFICATION' AND used_at IS NULL`,
        [req.user!.id]
      );
      await tx.query(
        `INSERT INTO email_tokens (user_id, purpose, token_hash, pending_email, expires_at)
         VALUES ($1, 'EMAIL_VERIFICATION', $2, $3, $4)`,
        [req.user!.id, tokenHash, normalizedEmail, expiresAt]
      );
      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'ADMIN_EMAIL_REGISTRATION_REQUESTED',
          entityType: 'user',
          entityId: req.user!.id,
          details: { pending_email: normalizedEmail },
          terminalId: req.terminalId ?? null,
        },
        tx
      );
    });

    const verifyUrl = `${env.email.appBaseUrl}/verify-email?token=${encodeURIComponent(rawToken)}`;
    const delivery = await sendTransactionalEmail({
      to: normalizedEmail,
      subject: 'Verify your Owner Email - Ice Cream Shop Kilifi POS',
      text: `Hello ${req.user!.full_name},\n\nConfirm this email address for your Ice Cream Shop Kilifi POS Administrator account (valid for 24 hours):\n${verifyUrl}\n`,
      html: `<p>Hello ${escapeHtml(req.user!.full_name)},</p><p>Confirm this email address for your Ice Cream Shop Kilifi POS Administrator account (valid for 24 hours): <a href="${verifyUrl}">Verify Email</a></p>`,
      meta: { purpose: 'EMAIL_VERIFICATION', rawToken },
    });

    res.json({
      message: delivery.delivered
        ? 'Verification link sent. Open the link in your inbox to complete one-time email registration.'
        : 'Verification token generated, but email delivery is not configured on this server.',
      delivered: delivery.delivered,
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/resend-verification', emailActionIpRateLimiter, emailActionRateLimiter, async (req, res, next) => {
  try {
    const parsed = emailOnlySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please enter a valid email address' });
      return;
    }

    const normalizedEmail = parsed.data.email.toLowerCase();
    const userRes = await getDb().query<{
      id: string;
      full_name: string;
      email: string;
      email_verified: boolean;
      is_active: boolean;
    }>(
      `SELECT id, full_name, email, email_verified, is_active
       FROM users
       WHERE LOWER(email) = $1
       LIMIT 1`,
      [normalizedEmail]
    );

    const user = userRes.rows[0];
    if (user && user.is_active && !user.email_verified) {
      const { rawToken, tokenHash } = generateSecureEmailToken();
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

      await getDb().transaction(async (tx) => {
        await tx.query(
          `UPDATE email_tokens SET used_at = NOW()
           WHERE user_id = $1 AND purpose = 'EMAIL_VERIFICATION' AND used_at IS NULL`,
          [user.id]
        );
        await tx.query(
          `INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at)
           VALUES ($1, 'EMAIL_VERIFICATION', $2, $3)`,
          [user.id, tokenHash, expiresAt]
        );
      });

      const verifyUrl = `${env.email.appBaseUrl}/verify-email?token=${encodeURIComponent(rawToken)}`;
      await sendTransactionalEmail({
        to: user.email,
        subject: 'Verify your Ice Cream Shop Kilifi POS email',
        text: `Hello ${user.full_name},\n\nVerify your POS account email (valid for 24 hours):\n${verifyUrl}\n`,
        html: `<p>Hello ${escapeHtml(user.full_name)},</p><p>Verify your POS account email (valid for 24 hours): <a href="${verifyUrl}">Verify Email</a></p>`,
        meta: { purpose: 'EMAIL_VERIFICATION', rawToken },
      });

      await recordAudit({
        actorId: user.id,
        action: 'EMAIL_VERIFICATION_RESENT',
        entityType: 'user',
        entityId: user.id,
      });
    }

    // Generic non-enumerating response
    res.json({
      message: 'If an unverified active account exists for that email, a verification link has been sent.',
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/forgot-password', emailActionIpRateLimiter, emailActionRateLimiter, async (req, res, next) => {
  try {
    const parsed = emailOnlySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please enter a valid email address' });
      return;
    }

    const normalizedEmail = parsed.data.email.toLowerCase();
    const userRes = await getDb().query<{
      id: string;
      full_name: string;
      email: string;
      email_verified: boolean;
      is_active: boolean;
    }>(
      `SELECT id, full_name, email, email_verified, is_active
       FROM users
       WHERE LOWER(email) = $1
       LIMIT 1`,
      [normalizedEmail]
    );

    const user = userRes.rows[0];
    if (user && user.is_active && user.email_verified) {
      const { rawToken, tokenHash } = generateSecureEmailToken();
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

      await getDb().transaction(async (tx) => {
        await tx.query(
          `UPDATE email_tokens SET used_at = NOW()
           WHERE user_id = $1 AND purpose = 'PASSWORD_RESET' AND used_at IS NULL`,
          [user.id]
        );
        await tx.query(
          `INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at)
           VALUES ($1, 'PASSWORD_RESET', $2, $3)`,
          [user.id, tokenHash, expiresAt]
        );
      });

      const resetUrl = `${env.email.appBaseUrl}/reset-password?token=${encodeURIComponent(rawToken)}`;
      await sendTransactionalEmail({
        to: user.email,
        subject: 'Password Recovery - Ice Cream Shop Kilifi POS',
        text: `Hello ${user.full_name},\n\nReset your POS password using this link (valid for 30 minutes):\n${resetUrl}\n`,
        html: `<p>Hello ${escapeHtml(user.full_name)},</p><p>Reset your POS password (valid for 30 minutes): <a href="${resetUrl}">Reset Password</a></p>`,
        meta: { purpose: 'PASSWORD_RESET', rawToken },
      });

      await recordAudit({
        actorId: user.id,
        action: 'PASSWORD_RESET_REQUESTED',
        entityType: 'user',
        entityId: user.id,
      });
    }

    // Generic non-enumerating response
    res.json({
      message: 'If a verified active account exists for that email, a password recovery link has been sent.',
    });
  } catch (err) {
    next(err);
  }
});

const resetPasswordSchema = z.object({
  token: z.string().trim().min(16).max(256),
  newPassword: z.string().min(8).max(128),
});

authRouter.post('/reset-password', authIpRateLimiter, async (req, res, next) => {
  try {
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid token and password (minimum 8 characters) are required.' });
      return;
    }

    const tokenHash = hashEmailToken(parsed.data.token);
    const nextHash = await hashPassword(parsed.data.newPassword);

    const outcome = await getDb().transaction(async (tx) => {
      const tokRes = await tx.query<{
        id: string;
        user_id: string;
        expires_at: string;
        used_at: string | null;
      }>(
        `SELECT id, user_id, expires_at, used_at
         FROM email_tokens
         WHERE token_hash = $1 AND purpose = 'PASSWORD_RESET'
         FOR UPDATE`,
        [tokenHash]
      );
      const row = tokRes.rows[0];
      if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now()) {
        return { ok: false as const };
      }

      await tx.query('UPDATE email_tokens SET used_at = NOW() WHERE id = $1', [row.id]);
      await tx.query(
        'UPDATE users SET password_hash = $1, token_version = COALESCE(token_version, 1) + 1, updated_at = NOW() WHERE id = $2',
        [nextHash, row.user_id]
      );
      await recordAudit(
        {
          actorId: row.user_id,
          action: 'PASSWORD_RESET_COMPLETED',
          entityType: 'user',
          entityId: row.user_id,
        },
        tx
      );
      return { ok: true as const };
    });

    if (!outcome.ok) {
      res.status(400).json({ error: 'Password recovery link is invalid, expired, or has already been used.' });
      return;
    }

    res.json({ message: 'Password updated successfully. You may now sign in.' });
  } catch (err) {
    next(err);
  }
});
