import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { getDb } from '../db/pool.js';
import { recordAudit } from '../utils/audit.js';
import {
  assertAcceptanceNetworkAllowed,
  createAcceptanceGuardedFetch,
} from '../security/acceptanceNetworkPolicy.js';
import { createSsrfGuardedFetch } from '../security/remoteUrlPolicy.js';
import {
  computeImageVersionHash,
  parseVersionedProductImageUrl,
  validateImageUrlValue,
} from '../utils/imageValidation.js';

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

export async function safeParseJsonResponse<T = any>(res: Response, context: string): Promise<T> {
  const raw = await res.text();
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'undefined') {
    throw new Error(`Empty or undefined response body from Central ${context} (HTTP ${res.status})`);
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch (err: any) {
    throw new Error(
      `Invalid JSON response from Central ${context} (HTTP ${res.status}): ${err?.message || 'parse failed'}`
    );
  }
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

export async function saveStaffOfflineAuthToken(userId: string, token: string): Promise<void> {
  if (!userId || !token) return;
  const db = getDb();
  const res = await db.query<{ value: Record<string, string> | string }>(
    `SELECT value FROM sync_state WHERE key = 'staff_offline_tokens_v1'`
  );
  let map: Record<string, string> = {};
  const raw = res.rows[0]?.value;
  if (raw) {
    try {
      map = typeof raw === 'string' ? JSON.parse(raw) : { ...raw };
    } catch {
      map = {};
    }
  }
  map[userId] = token;
  await db.query(
    `INSERT INTO sync_state (key, value, updated_at)
     VALUES ('staff_offline_tokens_v1', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(map)]
  );
}

export async function getStaffOfflineAuthToken(userId: string): Promise<string | null> {
  if (!userId) return null;
  const db = getDb();
  const res = await db.query<{ value: Record<string, string> | string }>(
    `SELECT value FROM sync_state WHERE key = 'staff_offline_tokens_v1'`
  );
  const raw = res.rows[0]?.value;
  if (!raw) return null;
  try {
    const map = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return typeof map?.[userId] === 'string' ? map[userId] : null;
  } catch {
    return null;
  }
}

export async function recoverInterruptedOutbox(): Promise<number> {
  const res = await getDb().query(
    `UPDATE sync_outbox
     SET status = 'PENDING', updated_at = NOW()
     WHERE status = 'SYNCING'`
  );
  return res.rowCount ?? 0;
}

export async function resolveProductImagesForSnapshot(
  snapshot: any,
  baseUrl: string,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>
): Promise<{ fetchedCount: number; reusedCount: number }> {
  if (!snapshot || snapshot.catalogUnchanged === true || !Array.isArray(snapshot.products) || snapshot.products.length === 0) {
    return { fetchedCount: 0, reusedCount: 0 };
  }

  const db = getDb();
  const existingRes = await db.query<{ id: string; image_url: string | null }>(
    'SELECT id, image_url FROM products'
  );
  const localById = new Map<string, string | null>();
  for (const row of existingRes.rows) {
    localById.set(row.id, row.image_url ?? null);
  }

  let fetchedCount = 0;
  let reusedCount = 0;

  for (const p of snapshot.products) {
    const parsed = parseVersionedProductImageUrl(p.image_url);
    if (!parsed) continue;

    const existing = localById.get(p.id) ?? null;
    if (
      existing &&
      existing.trim().toLowerCase().startsWith('data:image/') &&
      parsed.version &&
      computeImageVersionHash(existing) === parsed.version
    ) {
      p.image_url = existing;
      reusedCount += 1;
      continue;
    }

    try {
      const imgRes = await fetchFn(`${baseUrl}${p.image_url}`, { method: 'GET' });
      if (imgRes.ok) {
        const contentType = (imgRes.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (buf.length > 0) {
          const dataUri = `data:${contentType};base64,${buf.toString('base64')}`;
          if (validateImageUrlValue(dataUri).valid) {
            p.image_url = dataUri;
            fetchedCount += 1;
            continue;
          }
        }
      }
    } catch {
      // Non-fatal: preserve existing local data URI if available so offline sync never fails
    }

    if (existing && existing.trim().toLowerCase().startsWith('data:image/')) {
      p.image_url = existing;
      reusedCount += 1;
    }
  }

  return { fetchedCount, reusedCount };
}

export async function applySnapshotToLocalDb(snapshot: any): Promise<void> {
  const db = getDb();
  const cfg = await getHybridDeviceConfig();
  await db.transaction(async (tx) => {
    const outboxDirtyRes = await tx.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM sync_outbox WHERE status IN ('PENDING', 'FAILED', 'SYNCING')`
    );
    const hasPendingOutbox = Number(outboxDirtyRes.rows[0]?.count ?? 0) > 0;

    if (snapshot.catalogUnchanged !== true) {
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
           stock_units = ${hasPendingOutbox ? 'flavours.stock_units' : 'EXCLUDED.stock_units'},
           is_active = EXCLUDED.is_active,
           updated_at = NOW()`,
        [f.id, f.name, Number(f.stock_units ?? 0), f.is_active !== false]
      );
    }

    for (const p of snapshot.products || []) {
      const plainEnabled = p.plain_enabled !== undefined ? Boolean(p.plain_enabled) : true;
      const toppingsEnabled =
        p.toppings_enabled !== undefined
          ? Boolean(p.toppings_enabled)
          : p.toppings_price !== null && p.toppings_price !== undefined;
      await tx.query(
        `INSERT INTO products (
          id, category_id, flavour_id, name, description, image_url, base_price, toppings_price,
          plain_enabled, toppings_enabled,
          stock_units, low_stock_threshold, is_active, purchase_unit, consumption_unit, scoops_per_packet, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NOW())
        ON CONFLICT (id) DO UPDATE SET
          category_id = EXCLUDED.category_id,
          flavour_id = EXCLUDED.flavour_id,
          name = EXCLUDED.name,
          description = EXCLUDED.description,
          image_url = EXCLUDED.image_url,
          base_price = EXCLUDED.base_price,
          toppings_price = EXCLUDED.toppings_price,
          plain_enabled = EXCLUDED.plain_enabled,
          toppings_enabled = EXCLUDED.toppings_enabled,
          stock_units = ${hasPendingOutbox ? 'products.stock_units' : 'EXCLUDED.stock_units'},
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
          p.description ?? null,
          p.image_url ?? null,
          Number(p.base_price),
          p.toppings_price !== null && p.toppings_price !== undefined ? Number(p.toppings_price) : null,
          plainEnabled,
          toppingsEnabled,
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
        [st.key, JSON.stringify(st.value ?? null)]
      );
    }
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
        const existingLocal = await tx.query<{ token_version: number }>(
          'SELECT COALESCE(token_version, 1) AS token_version FROM users WHERE id = $1',
          [u.id]
        );
        const prevLocalTv = Number(existingLocal.rows[0]?.token_version ?? 0);
        const incomingTv = Number(u.token_version ?? 1);
        const centralPasswordChanged = existingLocal.rows[0] !== undefined && incomingTv > prevLocalTv;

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
            password_hash = CASE WHEN $16 THEN '!REAUTH_REQUIRED!' ELSE users.password_hash END,
            role = EXCLUDED.role,
            is_active = EXCLUDED.is_active,
            can_manage_products = EXCLUDED.can_manage_products,
            can_manage_inventory = EXCLUDED.can_manage_inventory,
            can_authorize_discounts = EXCLUDED.can_authorize_discounts,
            can_manage_recipes = EXCLUDED.can_manage_recipes,
            can_manage_suppliers_purchases = EXCLUDED.can_manage_suppliers_purchases,
            can_manage_shifts = EXCLUDED.can_manage_shifts,
            token_version = GREATEST(COALESCE(users.token_version, 1), EXCLUDED.token_version)`,
          [
            u.id,
            u.username,
            u.full_name,
            u.email ?? null,
            Boolean(u.email_verified),
            '!ONLINE_LOGIN_REQUIRED!',
            u.role,
            Boolean(u.is_active),
            Boolean(u.can_manage_products),
            Boolean(u.can_manage_inventory),
            Boolean(u.can_authorize_discounts),
            Boolean(u.can_manage_recipes),
            Boolean(u.can_manage_suppliers_purchases),
            Boolean(u.can_manage_shifts),
            incomingTv,
            centralPasswordChanged,
          ]
        );

        await tx.query(
          `INSERT INTO device_offline_enrollments (device_id, user_id, offline_verifier_hash, expires_at, revoked_at)
           VALUES ($1, $2, '!ONLINE_LOGIN_REQUIRED!', $3, NULL)
           ON CONFLICT (device_id, user_id) DO UPDATE SET
             offline_verifier_hash = CASE WHEN $4 THEN '!REAUTH_REQUIRED!' ELSE device_offline_enrollments.offline_verifier_hash END,
             expires_at = EXCLUDED.expires_at,
             revoked_at = NULL,
             updated_at = NOW()`,
          [cfg.deviceId, u.id, u.expires_at, centralPasswordChanged]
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

    if (Array.isArray(snapshot.userProfiles) && snapshot.userProfiles.length > 0) {
      for (const up of snapshot.userProfiles) {
        if (!up?.id || !up?.username) continue;
        const conflictByUsername = await tx.query<{ id: string }>(
          'SELECT id FROM users WHERE username = $1 AND id <> $2',
          [up.username, up.id]
        );
        if (conflictByUsername.rows.length > 0) continue;
        await tx.query(
          `INSERT INTO users (id, username, full_name, password_hash, role, is_active)
           VALUES ($1, $2, $3, '!ONLINE_LOGIN_REQUIRED!', $4, $5)
           ON CONFLICT (id) DO UPDATE SET
             username = EXCLUDED.username,
             full_name = EXCLUDED.full_name,
             role = EXCLUDED.role,
             is_active = EXCLUDED.is_active`,
          [up.id, up.username, up.full_name || up.username, up.role || 'CASHIER', up.is_active !== false]
        );
      }
    }

    const activeOutboxRows = (
      await tx.query<{ entity_type: string; client_tx_id: string; payload_json: any }>(
        `SELECT entity_type, client_tx_id, payload_json
         FROM sync_outbox
         WHERE status IN ('PENDING', 'FAILED', 'SYNCING')`
      )
    ).rows;
    const pendingSaleClientIds = new Set<string>();
    const pendingShiftIds = new Set<string>();
    const pendingExpenseClientIds = new Set<string>();
    const pendingSettlementClientIds = new Set<string>();
    for (const row of activeOutboxRows) {
      if (row.entity_type === 'SALE' && row.client_tx_id) pendingSaleClientIds.add(row.client_tx_id);
      if (row.entity_type === 'EXPENDITURE' && row.client_tx_id) pendingExpenseClientIds.add(row.client_tx_id);
      if (row.entity_type === 'IN_HOUSE_SETTLEMENT' && row.client_tx_id) pendingSettlementClientIds.add(row.client_tx_id);
      if (row.entity_type === 'SHIFT') {
        const p = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json || '{}') : row.payload_json || {};
        if (typeof p.shiftId === 'string' && p.shiftId) pendingShiftIds.add(p.shiftId);
      }
    }

    const toIsoOrNull = (val: any): string | null => {
      if (!val) return null;
      const d = new Date(val);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    };

    const knownUserIds = new Set(
      (await tx.query<{ id: string }>('SELECT id FROM users')).rows.map((r) => r.id)
    );
    const safeUserId = (id: any): string | null =>
      typeof id === 'string' && knownUserIds.has(id) ? id : null;

    if (Array.isArray(snapshot.shifts) && snapshot.shifts.length > 0) {
      for (const sh of snapshot.shifts) {
        if (!sh?.id || pendingShiftIds.has(sh.id)) continue;
        const cashierId = safeUserId(sh.cashier_id);
        if (!cashierId) continue;

        await tx.query(
          `INSERT INTO shifts (
            id, cashier_id, terminal_id, status, opening_float, opened_at, closed_at,
            actual_closing_cash, expected_closing_cash, cash_variance, closing_notes,
            reconciled_by, reconciled_at, reconciliation_notes,
            approval_status, approved_by, approved_at, approval_notes,
            rejected_by, rejected_at, rejection_reason,
            cash_sales_total, cash_refunds_total, cash_movements_net
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            $8, $9, $10, $11,
            $12, $13, $14,
            $15, $16, $17, $18,
            $19, $20, $21,
            $22, $23, $24
          )
          ON CONFLICT (id) DO UPDATE SET
            status = EXCLUDED.status,
            closed_at = COALESCE(EXCLUDED.closed_at, shifts.closed_at),
            actual_closing_cash = COALESCE(EXCLUDED.actual_closing_cash, shifts.actual_closing_cash),
            expected_closing_cash = COALESCE(EXCLUDED.expected_closing_cash, shifts.expected_closing_cash),
            cash_variance = COALESCE(EXCLUDED.cash_variance, shifts.cash_variance),
            closing_notes = COALESCE(EXCLUDED.closing_notes, shifts.closing_notes),
            reconciled_by = COALESCE(EXCLUDED.reconciled_by, shifts.reconciled_by),
            reconciled_at = COALESCE(EXCLUDED.reconciled_at, shifts.reconciled_at),
            reconciliation_notes = COALESCE(EXCLUDED.reconciliation_notes, shifts.reconciliation_notes),
            approval_status = COALESCE(EXCLUDED.approval_status, shifts.approval_status),
            approved_by = COALESCE(EXCLUDED.approved_by, shifts.approved_by),
            approved_at = COALESCE(EXCLUDED.approved_at, shifts.approved_at),
            approval_notes = COALESCE(EXCLUDED.approval_notes, shifts.approval_notes),
            rejected_by = COALESCE(EXCLUDED.rejected_by, shifts.rejected_by),
            rejected_at = COALESCE(EXCLUDED.rejected_at, shifts.rejected_at),
            rejection_reason = COALESCE(EXCLUDED.rejection_reason, shifts.rejection_reason),
            cash_sales_total = COALESCE(EXCLUDED.cash_sales_total, shifts.cash_sales_total),
            cash_refunds_total = COALESCE(EXCLUDED.cash_refunds_total, shifts.cash_refunds_total),
            cash_movements_net = COALESCE(EXCLUDED.cash_movements_net, shifts.cash_movements_net)`,
          [
            sh.id,
            cashierId,
            sh.terminal_id || 'WEB-POS-1',
            sh.status || 'OPEN',
            Number(sh.opening_float ?? 0),
            toIsoOrNull(sh.opened_at) || new Date().toISOString(),
            toIsoOrNull(sh.closed_at),
            sh.actual_closing_cash !== null && sh.actual_closing_cash !== undefined ? Number(sh.actual_closing_cash) : null,
            sh.expected_closing_cash !== null && sh.expected_closing_cash !== undefined ? Number(sh.expected_closing_cash) : null,
            sh.cash_variance !== null && sh.cash_variance !== undefined ? Number(sh.cash_variance) : null,
            sh.closing_notes ?? null,
            safeUserId(sh.reconciled_by),
            toIsoOrNull(sh.reconciled_at),
            sh.reconciliation_notes ?? null,
            sh.approval_status ?? null,
            safeUserId(sh.approved_by),
            toIsoOrNull(sh.approved_at),
            sh.approval_notes ?? null,
            safeUserId(sh.rejected_by),
            toIsoOrNull(sh.rejected_at),
            sh.rejection_reason ?? null,
            sh.cash_sales_total !== null && sh.cash_sales_total !== undefined ? Number(sh.cash_sales_total) : null,
            sh.cash_refunds_total !== null && sh.cash_refunds_total !== undefined ? Number(sh.cash_refunds_total) : null,
            sh.cash_movements_net !== null && sh.cash_movements_net !== undefined ? Number(sh.cash_movements_net) : null,
          ]
        );
      }
    }

    if (Array.isArray(snapshot.shiftCashMovements) && snapshot.shiftCashMovements.length > 0) {
      const localShiftIds = new Set(
        (await tx.query<{ id: string }>('SELECT id FROM shifts')).rows.map((r) => r.id)
      );
      for (const m of snapshot.shiftCashMovements) {
        if (!m?.id || !m?.shift_id || pendingShiftIds.has(m.shift_id) || !localShiftIds.has(m.shift_id)) continue;
        await tx.query(
          `INSERT INTO shift_cash_movements (id, shift_id, type, amount, reason, actor_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO NOTHING`,
          [
            m.id,
            m.shift_id,
            m.type,
            Number(m.amount),
            m.reason || 'Cash movement',
            safeUserId(m.actor_id),
            toIsoOrNull(m.created_at) || new Date().toISOString(),
          ]
        );
      }
    }

    const saleIdMap = new Map<string, string>();
    const skippedCentralSaleIds = new Set<string>();
    const localProdIds = new Set(
      (await tx.query<{ id: string }>('SELECT id FROM products')).rows.map((r) => r.id)
    );
    const localFlavIds = new Set(
      (await tx.query<{ id: string }>('SELECT id FROM flavours')).rows.map((r) => r.id)
    );
    const localShiftIds = new Set(
      (await tx.query<{ id: string }>('SELECT id FROM shifts')).rows.map((r) => r.id)
    );

    if (Array.isArray(snapshot.sales) && snapshot.sales.length > 0) {
      for (const s of snapshot.sales) {
        if (!s?.id || !s?.client_tx_id) continue;
        if (pendingSaleClientIds.has(s.client_tx_id)) {
          skippedCentralSaleIds.add(s.id);
          continue;
        }
        const cashierId = safeUserId(s.cashier_id);
        if (!cashierId) {
          skippedCentralSaleIds.add(s.id);
          continue;
        }
        const safeShiftId = typeof s.shift_id === 'string' && localShiftIds.has(s.shift_id) ? s.shift_id : null;

        const existingSale = await tx.query<{ id: string }>(
          'SELECT id FROM sales WHERE client_tx_id = $1 OR id = $2 LIMIT 1',
          [s.client_tx_id, s.id]
        );
        const targetSaleId = existingSale.rows[0]?.id ?? s.id;
        saleIdMap.set(s.id, targetSaleId);

        if (existingSale.rows[0]) {
          await tx.query(
            `UPDATE sales SET
              shift_id = COALESCE($2, shift_id),
              status = $3,
              sync_status = $4,
              sync_notes = $5,
              synced_at = COALESCE($6, synced_at),
              refunded_by = COALESCE($7, refunded_by),
              refund_reason = COALESCE($8, refund_reason),
              refunded_at = COALESCE($9, refunded_at)
             WHERE id = $1`,
            [
              targetSaleId,
              safeShiftId,
              s.status || 'COMPLETED',
              s.sync_status || 'SYNCED',
              s.sync_notes ?? null,
              toIsoOrNull(s.synced_at),
              safeUserId(s.refunded_by),
              s.refund_reason ?? null,
              toIsoOrNull(s.refunded_at),
            ]
          );
        } else {
          await tx.query(
            `INSERT INTO sales (
              id, client_tx_id, receipt_number, terminal_id, cashier_id, shift_id,
              subtotal, discount_amount, discount_reason, discount_authorized_by,
              tax_rate, tax_amount, total_amount, status, sync_status, sync_notes,
              created_offline, sold_at, synced_at, refunded_by, refund_reason, refunded_at, payload_hash
            ) VALUES (
              $1, $2, $3, $4, $5, $6,
              $7, $8, $9, $10,
              $11, $12, $13, $14, $15, $16,
              $17, $18, $19, $20, $21, $22, $23
            )
            ON CONFLICT (id) DO NOTHING`,
            [
              targetSaleId,
              s.client_tx_id,
              s.receipt_number,
              s.terminal_id || 'WEB-POS-1',
              cashierId,
              safeShiftId,
              Number(s.subtotal ?? 0),
              Number(s.discount_amount ?? 0),
              s.discount_reason ?? null,
              safeUserId(s.discount_authorized_by),
              Number(s.tax_rate ?? 0),
              Number(s.tax_amount ?? 0),
              Number(s.total_amount ?? 0),
              s.status || 'COMPLETED',
              s.sync_status || 'SYNCED',
              s.sync_notes ?? null,
              Boolean(s.created_offline),
              toIsoOrNull(s.sold_at) || new Date().toISOString(),
              toIsoOrNull(s.synced_at) || new Date().toISOString(),
              safeUserId(s.refunded_by),
              s.refund_reason ?? null,
              toIsoOrNull(s.refunded_at),
              s.payload_hash ?? null,
            ]
          );
        }
      }
    }

    if (Array.isArray(snapshot.saleItems) && snapshot.saleItems.length > 0) {
      const localSaleIds = new Set(
        (await tx.query<{ id: string }>('SELECT id FROM sales')).rows.map((r) => r.id)
      );
      for (const si of snapshot.saleItems) {
        if (!si?.id || !si?.sale_id || skippedCentralSaleIds.has(si.sale_id)) continue;
        const targetSaleId = saleIdMap.get(si.sale_id) ?? si.sale_id;
        if (!localSaleIds.has(targetSaleId) || !si.product_id || !localProdIds.has(si.product_id)) continue;
        if (targetSaleId !== si.sale_id) {
          const existingItemCheck = await tx.query<{ id: string }>(
            'SELECT id FROM sale_items WHERE sale_id = $1 LIMIT 1',
            [targetSaleId]
          );
          if (existingItemCheck.rows.length > 0) continue;
        }
        const safeFlavourId = typeof si.flavour_id === 'string' && localFlavIds.has(si.flavour_id) ? si.flavour_id : null;

        await tx.query(
          `INSERT INTO sale_items (
            id, sale_id, product_id, product_name_snapshot, category_name_snapshot,
            flavour_id, flavour_name_snapshot, has_toppings, quantity, unit_price, line_total
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
          ON CONFLICT (id) DO NOTHING`,
          [
            si.id,
            targetSaleId,
            si.product_id,
            si.product_name_snapshot || 'Item',
            si.category_name_snapshot || 'Menu',
            safeFlavourId,
            si.flavour_name_snapshot ?? null,
            Boolean(si.has_toppings),
            Math.max(1, Math.round(Number(si.quantity ?? 1))),
            Number(si.unit_price ?? 0),
            Number(si.line_total ?? 0),
          ]
        );
      }
    }

    const paymentIdMap = new Map<string, string>();
    if (Array.isArray(snapshot.payments) && snapshot.payments.length > 0) {
      const localSaleIds = new Set(
        (await tx.query<{ id: string }>('SELECT id FROM sales')).rows.map((r) => r.id)
      );
      for (const p of snapshot.payments) {
        if (!p?.id || !p?.sale_id || skippedCentralSaleIds.has(p.sale_id)) continue;
        const targetSaleId = saleIdMap.get(p.sale_id) ?? p.sale_id;
        if (!localSaleIds.has(targetSaleId)) continue;

        const existingPay = p.client_payment_id
          ? await tx.query<{ id: string }>(
              'SELECT id FROM payments WHERE client_payment_id = $1 OR id = $2 LIMIT 1',
              [p.client_payment_id, p.id]
            )
          : await tx.query<{ id: string }>('SELECT id FROM payments WHERE id = $1 LIMIT 1', [p.id]);

        const targetPayId = existingPay.rows[0]?.id ?? p.id;
        paymentIdMap.set(p.id, targetPayId);

        if (!existingPay.rows[0] && targetSaleId !== p.sale_id) {
          const existingSalePay = await tx.query<{ id: string }>(
            'SELECT id FROM payments WHERE sale_id = $1 AND method = $2 AND amount = $3 LIMIT 1',
            [targetSaleId, p.method, Number(p.amount ?? 0)]
          );
          if (existingSalePay.rows[0]) {
            paymentIdMap.set(p.id, existingSalePay.rows[0].id);
            continue;
          }
        }

        if (existingPay.rows[0]) {
          await tx.query(
            `UPDATE payments SET
              status = $2,
              verified_by = COALESCE($3, verified_by),
              verified_at = COALESCE($4, verified_at),
              in_house_settled = $5,
              in_house_settled_at = COALESCE($6, in_house_settled_at),
              in_house_settled_method = COALESCE($7, in_house_settled_method),
              in_house_settled_by = COALESCE($8, in_house_settled_by),
              in_house_status = COALESCE($9, in_house_status),
              in_house_amount_paid = $10,
              verification_status = $11
             WHERE id = $1`,
            [
              targetPayId,
              p.status || 'PAID',
              safeUserId(p.verified_by),
              toIsoOrNull(p.verified_at),
              Boolean(p.in_house_settled),
              toIsoOrNull(p.in_house_settled_at),
              p.in_house_settled_method ?? null,
              safeUserId(p.in_house_settled_by),
              p.in_house_status ?? null,
              Number(p.in_house_amount_paid ?? 0),
              p.verification_status || 'NOT_CONFIRMED',
            ]
          );
        } else {
          await tx.query(
            `INSERT INTO payments (
              id, sale_id, method, amount, status, transaction_reference,
              amount_tendered, change_given, verified_by, verified_at,
              mpesa_mode, account_reference, mpesa_receipt_number, payer_phone,
              in_house_person, in_house_settled, in_house_settled_at, in_house_settled_method,
              in_house_settled_by, in_house_status, in_house_amount_paid,
              verification_status, client_payment_id, created_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6,
              $7, $8, $9, $10,
              $11, $12, $13, $14,
              $15, $16, $17, $18,
              $19, $20, $21,
              $22, $23, $24
            )
            ON CONFLICT (id) DO NOTHING`,
            [
              targetPayId,
              targetSaleId,
              p.method,
              Number(p.amount ?? 0),
              p.status || 'PAID',
              p.transaction_reference ?? null,
              p.amount_tendered !== null && p.amount_tendered !== undefined ? Number(p.amount_tendered) : null,
              p.change_given !== null && p.change_given !== undefined ? Number(p.change_given) : null,
              safeUserId(p.verified_by),
              toIsoOrNull(p.verified_at),
              p.mpesa_mode ?? null,
              p.account_reference ?? null,
              p.mpesa_receipt_number ?? null,
              p.payer_phone ?? null,
              p.in_house_person ?? null,
              Boolean(p.in_house_settled),
              toIsoOrNull(p.in_house_settled_at),
              p.in_house_settled_method ?? null,
              safeUserId(p.in_house_settled_by),
              p.in_house_status ?? null,
              Number(p.in_house_amount_paid ?? 0),
              p.verification_status || 'NOT_CONFIRMED',
              p.client_payment_id ?? null,
              toIsoOrNull(p.created_at) || new Date().toISOString(),
            ]
          );
        }
      }
    }

    if (Array.isArray(snapshot.inHouseSettlements) && snapshot.inHouseSettlements.length > 0) {
      const localSaleIds = new Set(
        (await tx.query<{ id: string }>('SELECT id FROM sales')).rows.map((r) => r.id)
      );
      const localPayIds = new Set(
        (await tx.query<{ id: string }>('SELECT id FROM payments')).rows.map((r) => r.id)
      );
      for (const ihs of snapshot.inHouseSettlements) {
        if (!ihs?.id || !ihs?.sale_id || !ihs?.payment_id) continue;
        if (ihs.client_settlement_id && pendingSettlementClientIds.has(ihs.client_settlement_id)) continue;
        const targetSaleId = saleIdMap.get(ihs.sale_id) ?? ihs.sale_id;
        const targetPayId = paymentIdMap.get(ihs.payment_id) ?? ihs.payment_id;
        const receivedBy = safeUserId(ihs.received_by);
        if (!localSaleIds.has(targetSaleId) || !localPayIds.has(targetPayId) || !receivedBy) continue;

        const existingSettlement = ihs.client_settlement_id
          ? await tx.query<{ id: string }>(
              'SELECT id FROM in_house_settlements WHERE client_settlement_id = $1 OR id = $2 LIMIT 1',
              [ihs.client_settlement_id, ihs.id]
            )
          : await tx.query<{ id: string }>('SELECT id FROM in_house_settlements WHERE id = $1 LIMIT 1', [ihs.id]);
        if (existingSettlement.rows.length > 0) continue;

        await tx.query(
          `INSERT INTO in_house_settlements (
            id, payment_id, sale_id, client_settlement_id, amount,
            settled_method, transaction_reference, received_by, notes, settled_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          ON CONFLICT DO NOTHING`,
          [
            ihs.id,
            targetPayId,
            targetSaleId,
            ihs.client_settlement_id ?? null,
            Number(ihs.amount ?? 0),
            ihs.settled_method || 'CASH',
            ihs.transaction_reference ?? null,
            receivedBy,
            ihs.notes ?? null,
            toIsoOrNull(ihs.settled_at) || new Date().toISOString(),
          ]
        );
      }
    }

    if (Array.isArray(snapshot.dailyExpenditures) && snapshot.dailyExpenditures.length > 0) {
      for (const e of snapshot.dailyExpenditures) {
        if (!e?.id) continue;
        if (e.client_expense_id && pendingExpenseClientIds.has(e.client_expense_id)) continue;
        const submittedBy = safeUserId(e.submitted_by);
        if (!submittedBy) continue;

        const existingExp = e.client_expense_id
          ? await tx.query<{ id: string }>(
              'SELECT id FROM daily_expenditures WHERE client_expense_id = $1 OR id = $2 LIMIT 1',
              [e.client_expense_id, e.id]
            )
          : await tx.query<{ id: string }>('SELECT id FROM daily_expenditures WHERE id = $1 LIMIT 1', [e.id]);
        const targetExpId = existingExp.rows[0]?.id ?? e.id;

        if (existingExp.rows[0]) {
          await tx.query(
            `UPDATE daily_expenditures SET
              status = $2,
              reviewed_by = COALESCE($3, reviewed_by),
              reviewed_at = COALESCE($4, reviewed_at),
              review_note = COALESCE($5, review_note)
             WHERE id = $1`,
            [
              targetExpId,
              e.status || 'PENDING_APPROVAL',
              safeUserId(e.reviewed_by),
              toIsoOrNull(e.reviewed_at),
              e.review_note ?? null,
            ]
          );
        } else {
          await tx.query(
            `INSERT INTO daily_expenditures (
              id, client_expense_id, purchased_by_name, description, category,
              quantity, unit_of_measure, unit_cost, total_cost, receipt_reference,
              notes, status, submitted_by, submitted_at, reviewed_by, reviewed_at, review_note
            ) VALUES (
              $1, $2, $3, $4, $5,
              $6, $7, $8, $9, $10,
              $11, $12, $13, $14, $15, $16, $17
            )
            ON CONFLICT (id) DO NOTHING`,
            [
              targetExpId,
              e.client_expense_id ?? null,
              e.purchased_by_name || 'Staff',
              e.description || 'Expense',
              e.category || 'General',
              Number(e.quantity ?? 1),
              e.unit_of_measure || 'unit',
              Number(e.unit_cost ?? 0),
              Number(e.total_cost ?? 0),
              e.receipt_reference ?? null,
              e.notes ?? null,
              e.status || 'PENDING_APPROVAL',
              submittedBy,
              toIsoOrNull(e.submitted_at) || new Date().toISOString(),
              safeUserId(e.reviewed_by),
              toIsoOrNull(e.reviewed_at),
              e.review_note ?? null,
            ]
          );
        }
      }
    }

    if (Array.isArray(snapshot.productPurchases) && snapshot.productPurchases.length > 0) {
      const localProdIds = new Set(
        (await tx.query<{ id: string }>('SELECT id FROM products')).rows.map((r) => r.id)
      );
      const localSupIds = new Set(
        (await tx.query<{ id: string }>('SELECT id FROM suppliers')).rows.map((r) => r.id)
      );
      const localUserIds = new Set(
        (await tx.query<{ id: string }>('SELECT id FROM users')).rows.map((r) => r.id)
      );
      const pendingPurchaseClientIds = new Set(
        (
          await tx.query<{ client_tx_id: string }>(
            `SELECT client_tx_id FROM sync_outbox
             WHERE entity_type = 'PURCHASE' AND status IN ('PENDING', 'FAILED', 'SYNCING')`
          )
        ).rows.map((r) => r.client_tx_id)
      );

      for (const pp of snapshot.productPurchases) {
        if (!pp?.id || !pp?.product_id || !localProdIds.has(pp.product_id)) continue;
        const clientPurchaseId = pp.client_purchase_id ?? null;
        if (clientPurchaseId && pendingPurchaseClientIds.has(clientPurchaseId)) {
          continue;
        }

        const safeSupplierId = pp.supplier_id && localSupIds.has(pp.supplier_id) ? pp.supplier_id : null;
        const safeActorId = pp.actor_id && localUserIds.has(pp.actor_id) ? pp.actor_id : null;
        const safeEditedBy = pp.edited_by && localUserIds.has(pp.edited_by) ? pp.edited_by : null;
        const safeDeletedBy = pp.deleted_by && localUserIds.has(pp.deleted_by) ? pp.deleted_by : null;

        let targetId = pp.id;
        if (clientPurchaseId) {
          const existingByClient = await tx.query<{ id: string }>(
            'SELECT id FROM product_purchases WHERE client_purchase_id = $1',
            [clientPurchaseId]
          );
          if (existingByClient.rows[0]) {
            targetId = existingByClient.rows[0].id;
          }
        }

        await tx.query(
          `INSERT INTO product_purchases (
            id, product_id, supplier_id, packets_purchased, scoops_per_packet_snapshot,
            total_scoops_received, total_cost, cost_per_scoop, purchase_date, notes,
            actor_id, client_purchase_id, purchase_unit, subtotal, vat_rate,
            vat_amount, vat_treatment, edited_by, edited_at, edit_reason,
            status, deleted_at, deleted_by, delete_reason, created_at
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9, $10,
            $11, $12, $13, $14, $15,
            $16, $17, $18, $19, $20,
            $21, $22, $23, $24, $25
          )
          ON CONFLICT (id) DO UPDATE SET
            product_id = EXCLUDED.product_id,
            supplier_id = EXCLUDED.supplier_id,
            packets_purchased = EXCLUDED.packets_purchased,
            scoops_per_packet_snapshot = EXCLUDED.scoops_per_packet_snapshot,
            total_scoops_received = EXCLUDED.total_scoops_received,
            total_cost = EXCLUDED.total_cost,
            cost_per_scoop = EXCLUDED.cost_per_scoop,
            purchase_date = EXCLUDED.purchase_date,
            notes = EXCLUDED.notes,
            actor_id = COALESCE(EXCLUDED.actor_id, product_purchases.actor_id),
            purchase_unit = EXCLUDED.purchase_unit,
            subtotal = EXCLUDED.subtotal,
            vat_rate = EXCLUDED.vat_rate,
            vat_amount = EXCLUDED.vat_amount,
            vat_treatment = EXCLUDED.vat_treatment,
            edited_by = COALESCE(EXCLUDED.edited_by, product_purchases.edited_by),
            edited_at = EXCLUDED.edited_at,
            edit_reason = EXCLUDED.edit_reason,
            status = EXCLUDED.status,
            deleted_at = EXCLUDED.deleted_at,
            deleted_by = COALESCE(EXCLUDED.deleted_by, product_purchases.deleted_by),
            delete_reason = EXCLUDED.delete_reason`,
          [
            targetId,
            pp.product_id,
            safeSupplierId,
            Number(pp.packets_purchased),
            Number(pp.scoops_per_packet_snapshot),
            Math.round(Number(pp.total_scoops_received)),
            Number(pp.total_cost),
            Number(pp.cost_per_scoop),
            pp.purchase_date ? new Date(pp.purchase_date).toISOString() : new Date().toISOString(),
            pp.notes ?? null,
            safeActorId,
            clientPurchaseId,
            pp.purchase_unit || 'Packet',
            Number(pp.subtotal ?? pp.total_cost ?? 0),
            Number(pp.vat_rate ?? 0),
            Number(pp.vat_amount ?? 0),
            pp.vat_treatment || 'EXEMPT',
            safeEditedBy,
            pp.edited_at ? new Date(pp.edited_at).toISOString() : null,
            pp.edit_reason ?? null,
            pp.status || 'ACTIVE',
            pp.deleted_at ? new Date(pp.deleted_at).toISOString() : null,
            safeDeletedBy,
            pp.delete_reason ?? null,
            pp.created_at ? new Date(pp.created_at).toISOString() : new Date().toISOString(),
          ]
        );
      }
    }

    if (Array.isArray(snapshot.productStockMovements) && snapshot.productStockMovements.length > 0) {
      const localProdIds = new Set(
        (await tx.query<{ id: string }>('SELECT id FROM products')).rows.map((r) => r.id)
      );
      const localFlavIds = new Set(
        (await tx.query<{ id: string }>('SELECT id FROM flavours')).rows.map((r) => r.id)
      );
      const knownUserIds = new Set(
        (await tx.query<{ id: string }>('SELECT id FROM users')).rows.map((r) => r.id)
      );
      for (const m of snapshot.productStockMovements) {
        if (!m?.id || !m?.product_id || !localProdIds.has(m.product_id)) continue;
        const safeFlavourId = typeof m.flavour_id === 'string' && localFlavIds.has(m.flavour_id) ? m.flavour_id : null;
        const safeActorId = typeof m.actor_id === 'string' && knownUserIds.has(m.actor_id) ? m.actor_id : null;
        const safeRefId =
          m.reference_type === 'sale' && typeof m.reference_id === 'string'
            ? (saleIdMap.get(m.reference_id) ?? m.reference_id)
            : (m.reference_id ?? null);
        await tx.query(
          `INSERT INTO product_stock_movements (
            id, product_id, flavour_id, movement_type, quantity_delta, balance_after,
            reference_type, reference_id, idempotency_key, reason, actor_id, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          ON CONFLICT DO NOTHING`,
          [
            m.id,
            m.product_id,
            safeFlavourId,
            m.movement_type,
            Math.round(Number(m.quantity_delta ?? 0)),
            Math.round(Number(m.balance_after ?? 0)),
            m.reference_type ?? null,
            safeRefId,
            m.idempotency_key ?? null,
            m.reason ?? null,
            safeActorId,
            m.created_at ? new Date(m.created_at).toISOString() : new Date().toISOString(),
          ]
        );
      }
    }
  });
}

let hybridSyncActiveCount = 0;

export function isHybridSyncInProgress(): boolean {
  return hybridSyncActiveCount > 0;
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
  hybridSyncActiveCount += 1;
  try {
    return await runHybridSyncInternal(fetchFn, bearerToken);
  } finally {
    hybridSyncActiveCount = Math.max(0, hybridSyncActiveCount - 1);
  }
}

async function runHybridSyncInternal(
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
  const safeFetch = createAcceptanceGuardedFetch(createSsrfGuardedFetch(fetchFn));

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

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-device-id': cfg.deviceId,
    'x-device-token': cfg.deviceToken,
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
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
        const enrichedPayloads = await Promise.all(
          batchRows.map(async (r) => {
            const p = r.payload_json && typeof r.payload_json === 'object' ? { ...r.payload_json } : {};
            const actorId = p.cashierId || p.actorId;
            if (!p.staffOfflineAuthToken && !p.creatorAuthToken && typeof actorId === 'string' && actorId) {
              const cachedToken = await getStaffOfflineAuthToken(actorId);
              if (cachedToken) p.staffOfflineAuthToken = cachedToken;
            }
            return p;
          })
        );
        const syncRes = await safeFetch(`${baseUrl}${bc.endpoint}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ [bc.bodyKey]: enrichedPayloads }),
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

        const data = await safeParseJsonResponse<{
          results: Array<Record<string, any>>;
        }>(syncRes, `sync ${bc.endpoint}`);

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

    // Pull central snapshot (incremental with overlap + paginated so large initial syncs never omit records)
    const cursorRes = await db.query<{ value: any }>(
      `SELECT value FROM sync_state WHERE key = 'last_tx_snapshot_at'`
    );
    const rawCursor = cursorRes.rows[0]?.value;
    let lastTxSnapshotAt = '';
    if (typeof rawCursor === 'string') {
      try {
        const parsed = JSON.parse(rawCursor);
        lastTxSnapshotAt = typeof parsed === 'string' ? parsed.trim() : rawCursor.trim();
      } catch {
        lastTxSnapshotAt = rawCursor.trim();
      }
    }
    const catalogHashRes = await db.query<{ value: any }>(
      `SELECT value FROM sync_state WHERE key = 'catalog_hash'`
    );
    const rawCatalogHash = catalogHashRes.rows[0]?.value;
    let cachedCatalogHash = '';
    if (typeof rawCatalogHash === 'string') {
      try {
        const parsed = JSON.parse(rawCatalogHash);
        cachedCatalogHash = typeof parsed === 'string' ? parsed.trim() : rawCatalogHash.trim();
      } catch {
        cachedCatalogHash = rawCatalogHash.trim();
      }
    }
    let txOffset = 0;
    const txLimit = 500;
    let firstSnapshotAt: string | null = null;
    let latestCatalogHash: string | null = null;
    let pulled = false;

    while (true) {
      const qs = new URLSearchParams({
        txLimit: String(txLimit),
        txOffset: String(txOffset),
        imageMode: 'url',
      });
      if (lastTxSnapshotAt) {
        qs.set('since', lastTxSnapshotAt);
      }
      if (txOffset === 0 && cachedCatalogHash) {
        qs.set('catalogHash', cachedCatalogHash);
      }

      const snapRes = await safeFetch(`${baseUrl}/api/sync/snapshot?${qs.toString()}`, {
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

      if (!snapRes.ok) {
        throw new Error(`Central snapshot returned HTTP ${snapRes.status}`);
      }
      const snapshot = await safeParseJsonResponse<Record<string, any>>(snapRes, 'snapshot');
      if (!firstSnapshotAt && typeof snapshot.snapshotAt === 'string') {
        firstSnapshotAt = snapshot.snapshotAt;
      }
      if (!latestCatalogHash && typeof snapshot.catalogHash === 'string' && snapshot.catalogHash) {
        latestCatalogHash = snapshot.catalogHash;
      }
      await resolveProductImagesForSnapshot(snapshot, baseUrl, safeFetch);
      await applySnapshotToLocalDb(snapshot);
      pulled = true;

      if (!snapshot.hasMore) break;
      txOffset = typeof snapshot.nextOffset === 'number' ? snapshot.nextOffset : txOffset + txLimit;
    }

    if (firstSnapshotAt) {
      await db.query(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES ('last_tx_snapshot_at', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify(firstSnapshotAt)]
      );
    }
    if (latestCatalogHash && latestCatalogHash !== cachedCatalogHash) {
      await db.query(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES ('catalog_hash', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify(latestCatalogHash)]
      );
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
