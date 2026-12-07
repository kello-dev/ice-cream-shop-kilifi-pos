import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { getDb } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { recordAudit } from '../utils/audit.js';
import {
  assertAcceptanceNetworkAllowed,
  createAcceptanceGuardedFetch,
} from '../security/acceptanceNetworkPolicy.js';

export interface HybridDeviceConfig {
  deviceId: string;
  deviceName: string;
  terminalCode: string;
  deviceToken: string;
  remoteServerUrl: string;
  enrolledAt: string;
  lastSyncedAt?: string | null;
  lastError?: string | null;
  revoked?: boolean;
}

export async function getHybridDeviceConfig(): Promise<HybridDeviceConfig | null> {
  const res = await getDb().query<{ value: HybridDeviceConfig }>(
    `SELECT value FROM sync_state WHERE key = 'device_config'`
  );
  return res.rows[0]?.value ?? null;
}

export async function saveHybridDeviceConfig(cfg: HybridDeviceConfig): Promise<void> {
  await getDb().query(
    `INSERT INTO sync_state (key, value, updated_at)
     VALUES ('device_config', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(cfg)]
  );
}

export type OutboxEntityType =
  | 'SALE'
  | 'PURCHASE'
  | 'EXPENDITURE'
  | 'SHIFT'
  | 'IN_HOUSE_SETTLEMENT'
  | 'STOCK_ADJUSTMENT';

export async function enqueueSyncOutbox(
  tx: { query: (sql: string, params?: any[]) => Promise<any> },
  entityType: OutboxEntityType,
  clientTxId: string,
  payload: unknown
): Promise<void> {
  const payloadJson = JSON.stringify(payload);
  const payloadHash = crypto.createHash('sha256').update(payloadJson).digest('hex');
  await tx.query(
    `INSERT INTO sync_outbox (entity_type, client_tx_id, payload_json, payload_hash, status)
     VALUES ($1, $2, $3::jsonb, $4, 'PENDING')
     ON CONFLICT (client_tx_id) DO NOTHING`,
    [entityType, clientTxId, payloadJson, payloadHash]
  );
}

export async function recoverInterruptedOutbox(): Promise<number> {
  const res = await getDb().query(
    `UPDATE sync_outbox
     SET status = 'PENDING', updated_at = NOW()
     WHERE status = 'SYNCING'`
  );
  return res.rowCount ?? 0;
}

export async function applySnapshotToLocalDb(snapshot: any): Promise<void> {
  const db = getDb();
  const cfg = await getHybridDeviceConfig();
  await db.transaction(async (tx) => {
    for (const c of snapshot.categories || []) {
      const existingByName = await tx.query<{ id: string }>(
        'SELECT id FROM categories WHERE name = $1 AND id <> $2',
        [c.name, c.id]
      );
      if (existingByName.rows[0]) {
        const oldCatId = existingByName.rows[0].id;
        await tx.query(
          `DELETE FROM products WHERE category_id = $1 AND id NOT IN (SELECT DISTINCT product_id FROM sale_items)`,
          [oldCatId]
        );
        await tx.query('DELETE FROM categories WHERE id = $1', [oldCatId]);
      }
      await tx.query(
        `INSERT INTO categories (id, name, description, has_toppings_option, requires_flavour, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           description = EXCLUDED.description,
           has_toppings_option = EXCLUDED.has_toppings_option,
           requires_flavour = EXCLUDED.requires_flavour,
           sort_order = EXCLUDED.sort_order`,
        [c.id, c.name, c.description ?? null, Boolean(c.has_toppings_option), Boolean(c.requires_flavour), c.sort_order ?? 0]
      );
    }

    for (const f of snapshot.flavours || []) {
      const existingFlav = await tx.query<{ id: string }>(
        'SELECT id FROM flavours WHERE name = $1 AND id <> $2',
        [f.name, f.id]
      );
      if (existingFlav.rows[0]) {
        await tx.query(
          `DELETE FROM flavours WHERE id = $1 AND id NOT IN (SELECT DISTINCT flavour_id FROM sale_items WHERE flavour_id IS NOT NULL)`,
          [existingFlav.rows[0].id]
        );
      }
      await tx.query(
        `INSERT INTO flavours (id, name, stock_units, is_active, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           stock_units = EXCLUDED.stock_units,
           is_active = EXCLUDED.is_active,
           updated_at = NOW()`,
        [f.id, f.name, Number(f.stock_units ?? 0), f.is_active !== false]
      );
    }

    for (const p of snapshot.products || []) {
      await tx.query(
        `INSERT INTO products (
          id, category_id, flavour_id, name, base_price, toppings_price,
          stock_units, low_stock_threshold, is_active, purchase_unit, consumption_unit, scoops_per_packet, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
        ON CONFLICT (id) DO UPDATE SET
          category_id = EXCLUDED.category_id,
          flavour_id = EXCLUDED.flavour_id,
          name = EXCLUDED.name,
          base_price = EXCLUDED.base_price,
          toppings_price = EXCLUDED.toppings_price,
          stock_units = EXCLUDED.stock_units,
          low_stock_threshold = EXCLUDED.low_stock_threshold,
          is_active = EXCLUDED.is_active,
          purchase_unit = EXCLUDED.purchase_unit,
          consumption_unit = EXCLUDED.consumption_unit,
          scoops_per_packet = EXCLUDED.scoops_per_packet,
          updated_at = NOW()`,
        [
          p.id,
          p.category_id,
          p.flavour_id ?? null,
          p.name,
          Number(p.base_price),
          p.toppings_price !== null && p.toppings_price !== undefined ? Number(p.toppings_price) : null,
          Number(p.stock_units ?? 0),
          Number(p.low_stock_threshold ?? 5),
          p.is_active !== false,
          p.purchase_unit ?? 'packet',
          p.consumption_unit ?? 'scoop',
          Number(p.scoops_per_packet ?? 23),
        ]
      );
    }

    for (const s of snapshot.suppliers || []) {
      await tx.query(
        `INSERT INTO suppliers (id, name, contact_person, phone, email, is_active)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           contact_person = EXCLUDED.contact_person,
           phone = EXCLUDED.phone,
           email = EXCLUDED.email,
           is_active = EXCLUDED.is_active`,
        [s.id, s.name, s.contact_person ?? null, s.phone ?? null, s.email ?? null, s.is_active !== false]
      );
    }

    for (const st of snapshot.settings || []) {
      await tx.query(
        `INSERT INTO settings (key, value)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [st.key, JSON.stringify(st.value)]
      );
    }

    if (cfg && Array.isArray(snapshot.enrolledUsers)) {
      await tx.query(
        `INSERT INTO pos_devices (id, device_name, terminal_code, device_token_hash, is_active)
         VALUES ($1, $2, $3, $4, TRUE)
         ON CONFLICT (id) DO NOTHING`,
        [
          cfg.deviceId,
          cfg.deviceName,
          cfg.terminalCode,
          crypto.createHash('sha256').update(cfg.deviceToken).digest('hex'),
        ]
      );

      for (const u of snapshot.enrolledUsers) {
        const parsedVerifier = JSON.parse(u.offline_verifier_hash);
        await tx.query(
          `INSERT INTO users (
            id, username, full_name, email, email_verified, password_hash, role, is_active,
            can_manage_products, can_manage_inventory, can_authorize_discounts,
            can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts, token_version
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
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
            can_manage_shifts = EXCLUDED.can_manage_shifts,
            token_version = EXCLUDED.token_version`,
          [
            u.id,
            u.username,
            u.full_name,
            u.email ?? null,
            Boolean(u.email_verified),
            parsedVerifier.hash,
            u.role,
            Boolean(u.is_active),
            Boolean(u.can_manage_products),
            Boolean(u.can_manage_inventory),
            Boolean(u.can_authorize_discounts),
            Boolean(u.can_manage_recipes),
            Boolean(u.can_manage_suppliers_purchases),
            Boolean(u.can_manage_shifts),
            Number(u.token_version ?? 1),
          ]
        );

        await tx.query(
          `INSERT INTO device_offline_enrollments (device_id, user_id, offline_verifier_hash, expires_at, revoked_at)
           VALUES ($1, $2, $3, $4, NULL)
           ON CONFLICT (device_id, user_id) DO UPDATE SET
             offline_verifier_hash = EXCLUDED.offline_verifier_hash,
             expires_at = EXCLUDED.expires_at,
             revoked_at = NULL,
             updated_at = NOW()`,
          [cfg.deviceId, u.id, u.offline_verifier_hash, u.expires_at]
        );
      }
    }

    if (Array.isArray(snapshot.deactivatedUserIds) && snapshot.deactivatedUserIds.length > 0) {
      for (const deactivatedId of snapshot.deactivatedUserIds) {
        if (typeof deactivatedId !== 'string' || !deactivatedId.trim()) continue;
        await tx.query('UPDATE users SET is_active = FALSE, updated_at = NOW() WHERE id = $1', [deactivatedId]);
        await tx.query(
          'UPDATE device_offline_enrollments SET revoked_at = NOW(), updated_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
          [deactivatedId]
        );
      }
    }
  });
}

export async function runHybridSync(
  fetchFn: typeof fetch = fetch,
  bearerToken?: string
): Promise<{
  status: 'OK' | 'SKIPPED' | 'REVOKED' | 'ERROR';
  pushedCount: number;
  conflictCount: number;
  pulled: boolean;
  error?: string;
}> {
  const cfg = await getHybridDeviceConfig();
  if (!cfg || !cfg.remoteServerUrl) {
    return { status: 'SKIPPED', pushedCount: 0, conflictCount: 0, pulled: false };
  }
  if (cfg.revoked) {
    return { status: 'REVOKED', pushedCount: 0, conflictCount: 0, pulled: false, error: 'Device is revoked' };
  }

  let baseUrl: string;
  try {
    baseUrl = await assertAcceptanceNetworkAllowed(cfg.remoteServerUrl);
  } catch (policyErr: any) {
    return {
      status: 'ERROR',
      pushedCount: 0,
      conflictCount: 0,
      pulled: false,
      error: policyErr?.message || 'Blocked by acceptance network policy',
    };
  }
  const safeFetch = createAcceptanceGuardedFetch(fetchFn);

  await recoverInterruptedOutbox();
  const db = getDb();
  const pendingRows = await db.query<{
    id: string;
    entity_type: string;
    client_tx_id: string;
    payload_json: any;
    attempts: number;
  }>(
    `SELECT id, entity_type, client_tx_id, payload_json, attempts
     FROM sync_outbox
     WHERE status IN ('PENDING', 'FAILED')
       AND (next_retry_at IS NULL OR next_retry_at <= NOW())
     ORDER BY created_at ASC
     LIMIT 100`
  );

  let authToken = bearerToken;
  if (!authToken) {
    const adminUser = await db.query<{
      id: string;
      username: string;
      full_name: string;
      role: 'ADMIN' | 'MANAGER' | 'CASHIER';
      token_version: number;
      can_manage_products: boolean;
      can_manage_inventory: boolean;
      can_authorize_discounts: boolean;
      can_manage_recipes: boolean;
      can_manage_suppliers_purchases: boolean;
      can_manage_shifts: boolean;
    }>(
      `SELECT id, username, full_name, role, COALESCE(token_version, 1) AS token_version,
              can_manage_products, can_manage_inventory, can_authorize_discounts,
              can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts
       FROM users WHERE is_active = TRUE ORDER BY CASE WHEN role = 'ADMIN' THEN 0 ELSE 1 END LIMIT 1`
    );
    if (adminUser.rows[0]) {
      authToken = signAuthToken({
        id: adminUser.rows[0].id,
        role: adminUser.rows[0].role,
        token_version: adminUser.rows[0].token_version,
      });
    }
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-device-id': cfg.deviceId,
    'x-device-token': cfg.deviceToken,
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }

  let pushedCount = 0;
  let conflictCount = 0;

  const batchConfigs: Array<{
    entityType: OutboxEntityType;
    endpoint: string;
    bodyKey: string;
    resultIdKey: string;
  }> = [
    { entityType: 'SALE', endpoint: '/api/sync/transactions', bodyKey: 'transactions', resultIdKey: 'clientTxId' },
    { entityType: 'PURCHASE', endpoint: '/api/sync/purchases', bodyKey: 'purchases', resultIdKey: 'clientPurchaseId' },
    { entityType: 'EXPENDITURE', endpoint: '/api/sync/expenditures', bodyKey: 'expenditures', resultIdKey: 'clientExpenseId' },
    { entityType: 'SHIFT', endpoint: '/api/sync/shifts', bodyKey: 'shifts', resultIdKey: 'clientEventId' },
    {
      entityType: 'IN_HOUSE_SETTLEMENT',
      endpoint: '/api/sync/in-house-settlements',
      bodyKey: 'settlements',
      resultIdKey: 'clientSettlementId',
    },
    {
      entityType: 'STOCK_ADJUSTMENT',
      endpoint: '/api/sync/stock-adjustments',
      bodyKey: 'adjustments',
      resultIdKey: 'clientAdjustmentId',
    },
  ];

  let lastBatchError: string | null = null;
  try {
    for (const bc of batchConfigs) {
      const batchRows = pendingRows.rows.filter((r) => r.entity_type === bc.entityType);
      if (batchRows.length === 0) continue;

      const ids = batchRows.map((r) => r.id);
      await db.query(
        `UPDATE sync_outbox SET status = 'SYNCING', attempts = attempts + 1, updated_at = NOW()
         WHERE id = ANY($1::uuid[])`,
        [ids]
      );

      try {
        const syncRes = await safeFetch(`${baseUrl}${bc.endpoint}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ [bc.bodyKey]: batchRows.map((r) => r.payload_json) }),
        });

        if (syncRes.status === 403) {
          const body = (await syncRes.json().catch(() => ({}))) as any;
          if (body?.code === 'DEVICE_REVOKED') {
            await db.query(`UPDATE sync_outbox SET status = 'FAILED', updated_at = NOW() WHERE id = ANY($1::uuid[])`, [
              ids,
            ]);
            await saveHybridDeviceConfig({ ...cfg, revoked: true, lastError: body.error });
            await db.query('UPDATE device_offline_enrollments SET revoked_at = NOW() WHERE device_id = $1', [
              cfg.deviceId,
            ]);
            return { status: 'REVOKED', pushedCount, conflictCount, pulled: false, error: body.error };
          }
        }

        if (!syncRes.ok) {
          throw new Error(`Central sync ${bc.endpoint} returned HTTP ${syncRes.status}`);
        }

        const data = (await syncRes.json()) as {
          results: Array<Record<string, any>>;
        };

        for (const r of data.results || []) {
          const txId = String(r[bc.resultIdKey] || r.clientTxId || '');
          if (!txId) continue;
          if (r.status === 'SYNCED' || r.status === 'DEDUPLICATED') {
            pushedCount += 1;
            await db.query(
              `UPDATE sync_outbox SET status = 'SYNCED', synced_at = NOW(), last_error = NULL, updated_at = NOW()
               WHERE client_tx_id = $1`,
              [txId]
            );
          } else if (r.status === 'CONFLICT') {
            pushedCount += 1;
            conflictCount += 1;
            await db.query(
              `UPDATE sync_outbox SET status = 'CONFLICT', synced_at = NOW(), last_error = NULL, updated_at = NOW()
               WHERE client_tx_id = $1`,
              [txId]
            );
          } else {
            const matchedRow = batchRows.find((br) => br.client_tx_id === txId);
            const nextAttempts = Number(matchedRow?.attempts ?? 0) + 1;
            const backoffSec = Math.min(300, Math.pow(2, Math.min(nextAttempts, 6)) * 5);
            const nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
            await db.query(
              `UPDATE sync_outbox
               SET status = 'FAILED',
                   last_error = $2,
                   next_retry_at = $3,
                   updated_at = NOW()
               WHERE client_tx_id = $1`,
              [txId, r.error || 'Sync error', nextRetryAt]
            );
          }
        }
      } catch (batchErr: any) {
        const msg = batchErr?.message || `Sync failed for ${bc.entityType}`;
        lastBatchError = msg;
        const maxAttempts = Math.max(1, ...batchRows.map((br) => Number(br.attempts ?? 0) + 1));
        const backoffSec = Math.min(300, Math.pow(2, Math.min(maxAttempts, 6)) * 5);
        const nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
        await db.query(
          `UPDATE sync_outbox
           SET status = 'FAILED',
               last_error = $2,
               next_retry_at = $3,
               updated_at = NOW()
           WHERE id = ANY($1::uuid[]) AND status = 'SYNCING'`,
          [ids, msg, nextRetryAt]
        );
      }
    }

    // Refresh central identity verifiers for this device via explicit POST before pulling read-only snapshot
    await safeFetch(`${baseUrl}/api/sync/identities/sync`, {
      method: 'POST',
      headers,
    }).catch(() => null);

    // Pull central snapshot
    const snapRes = await safeFetch(`${baseUrl}/api/sync/snapshot`, {
      method: 'GET',
      headers,
    });

    if (snapRes.status === 403) {
      const body = (await snapRes.json().catch(() => ({}))) as any;
      if (body?.code === 'DEVICE_REVOKED') {
        await saveHybridDeviceConfig({ ...cfg, revoked: true, lastError: body.error });
        await db.query('UPDATE device_offline_enrollments SET revoked_at = NOW() WHERE device_id = $1', [
          cfg.deviceId,
        ]);
        return { status: 'REVOKED', pushedCount, conflictCount, pulled: false, error: body.error };
      }
    }

    let pulled = false;
    if (snapRes.ok) {
      const snapshot = await snapRes.json();
      await applySnapshotToLocalDb(snapshot);
      pulled = true;
    }

    await saveHybridDeviceConfig({
      ...cfg,
      lastSyncedAt: new Date().toISOString(),
      lastError: lastBatchError,
    });

    if (pushedCount > 0 || pulled) {
      await recordAudit({
        actorId: null,
        action: 'HYBRID_SYNC_COMPLETED',
        entityType: 'pos_device',
        entityId: cfg.deviceId,
        details: { pushedCount, conflictCount, pulled, lastBatchError },
      }).catch(() => {});
    }

    return {
      status: lastBatchError ? 'ERROR' : 'OK',
      pushedCount,
      conflictCount,
      pulled,
      ...(lastBatchError ? { error: lastBatchError } : {}),
    };
  } catch (err: any) {
    const msg = err?.message || 'Synchronization failed';
    const maxAttemptsRes = await db.query<{ max_attempts: number | null }>(
      `SELECT MAX(attempts) AS max_attempts FROM sync_outbox WHERE status = 'SYNCING'`
    );
    const maxAttempts = Number(maxAttemptsRes.rows[0]?.max_attempts ?? 1);
    const delaySeconds = Math.min(300, Math.pow(2, Math.min(maxAttempts, 6)) * 5);
    const nextRetryAt = new Date(Date.now() + delaySeconds * 1000).toISOString();
    await db.query(
      `UPDATE sync_outbox
       SET status = 'FAILED',
           last_error = $1,
           next_retry_at = $2,
           updated_at = NOW()
       WHERE status = 'SYNCING'`,
      [msg, nextRetryAt]
    );
    await saveHybridDeviceConfig({ ...cfg, lastError: msg });
    return { status: 'ERROR', pushedCount, conflictCount, pulled: false, error: msg };
  }
}

export function isHybridLocalEnabled(): boolean {
  return process.env.HYBRID_LOCAL_MODE === 'true' || env.hybridLocalMode;
}

let syncIntervalHandle: NodeJS.Timeout | null = null;
let syncLoopInFlight = false;

export function startHybridSyncLoop(intervalMs = 60_000): void {
  if (!isHybridLocalEnabled() || syncIntervalHandle) return;
  syncIntervalHandle = setInterval(async () => {
    if (syncLoopInFlight) return;
    syncLoopInFlight = true;
    try {
      await runHybridSync();
    } catch {
      // Errors are persisted to sync_state by runHybridSync
    } finally {
      syncLoopInFlight = false;
    }
  }, intervalMs);
  if (typeof syncIntervalHandle.unref === 'function') {
    syncIntervalHandle.unref();
  }
}

export function stopHybridSyncLoop(): void {
  if (syncIntervalHandle) {
    clearInterval(syncIntervalHandle);
    syncIntervalHandle = null;
  }
}
