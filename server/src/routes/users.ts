import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { getDb } from '../db/pool.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { generateSecureEmailToken, sendTransactionalEmail } from '../services/emailService.js';
import { hashPassword } from '../utils/password.js';
import { recordAudit } from '../utils/audit.js';
import { escapeHtml } from '../utils/validation.js';

export const usersRouter = Router();

usersRouter.use(requireAuth);

usersRouter.get('/', requireRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const result = await getDb().query(
      `SELECT id, username, full_name, email, email_verified, role, is_active,
              can_manage_products, can_manage_inventory, can_authorize_discounts,
              can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts,
              created_at, updated_at
       FROM users
       ORDER BY created_at DESC`
    );
    res.json({ users: result.rows });
  } catch (err) {
    next(err);
  }
});

const createUserSchema = z.object({
  username: z.string().trim().min(3).max(64).regex(/^[a-zA-Z0-9._-]+$/),
  full_name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().optional().or(z.literal('')),
  password: z.string().min(6).max(128),
  role: z.enum(['ADMIN', 'MANAGER', 'CASHIER']),
  can_manage_products: z.boolean().optional(),
  can_manage_inventory: z.boolean().optional(),
  can_authorize_discounts: z.boolean().optional(),
  can_manage_recipes: z.boolean().optional(),
  can_manage_suppliers_purchases: z.boolean().optional(),
  can_manage_shifts: z.boolean().optional(),
});

// Only ADMIN can create users and assign roles
usersRouter.post('/', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid user payload', details: parsed.error.flatten() });
      return;
    }

    const data = parsed.data;
    if (data.role === 'ADMIN' && (!data.email || !data.email.trim())) {
      res.status(400).json({ error: 'A valid email address is required for Administrator accounts.' });
      return;
    }

    const passwordHash = await hashPassword(data.password);

    const canManageProducts = data.role === 'ADMIN' ? true : Boolean(data.can_manage_products);
    const canManageInventory = data.role === 'ADMIN' ? true : Boolean(data.can_manage_inventory);
    const canAuthorizeDiscounts = data.role === 'ADMIN' ? true : (data.role === 'MANAGER' && Boolean(data.can_authorize_discounts));
    const canManageRecipes = data.role === 'ADMIN' ? true : (data.role === 'MANAGER' && Boolean(data.can_manage_recipes));
    const canManageSuppliers = data.role === 'ADMIN' ? true : (data.role === 'MANAGER' && Boolean(data.can_manage_suppliers_purchases));
    const canManageShifts = data.role === 'ADMIN' ? true : (data.role === 'MANAGER' && Boolean(data.can_manage_shifts));

    const result = await getDb().query(
      `INSERT INTO users (
        username, full_name, email, email_verified, password_hash, role, is_active,
        can_manage_products, can_manage_inventory, can_authorize_discounts,
        can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts, created_by
      ) VALUES ($1, $2, $3, FALSE, $4, $5, TRUE, $6, $7, $8, $9, $10, $11, $12)
      RETURNING id, username, full_name, email, email_verified, role, is_active,
                can_manage_products, can_manage_inventory, can_authorize_discounts,
                can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts, created_at`,
      [
        data.username,
        data.full_name,
        data.email || null,
        passwordHash,
        data.role,
        canManageProducts,
        canManageInventory,
        canAuthorizeDiscounts,
        canManageRecipes,
        canManageSuppliers,
        canManageShifts,
        req.user!.id,
      ]
    );

    const created = result.rows[0];
    let verificationEmailSent = false;
    if (created.email) {
      const { rawToken, tokenHash } = generateSecureEmailToken();
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      await getDb().query(
        `INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at)
         VALUES ($1, 'EMAIL_VERIFICATION', $2, $3)`,
        [created.id, tokenHash, expiresAt]
      );
      const verifyUrl = `${env.email.appBaseUrl}/verify-email?token=${encodeURIComponent(rawToken)}`;
      const delivery = await sendTransactionalEmail({
        to: created.email,
        subject: 'Verify your Ice Cream Shop Kilifi POS email',
        text: `Hello ${created.full_name},\n\nVerify your POS account email by opening this link (valid for 24 hours):\n${verifyUrl}\n`,
        html: `<p>Hello ${escapeHtml(created.full_name)},</p><p>Verify your Ice Cream Shop Kilifi POS account email (valid for 24 hours): <a href="${verifyUrl}">Verify Email</a></p>`,
        meta: { purpose: 'EMAIL_VERIFICATION', rawToken },
      });
      verificationEmailSent = delivery.delivered;
    }

    await recordAudit({
      actorId: req.user!.id,
      action: 'USER_CREATED',
      entityType: 'user',
      entityId: created.id,
      details: { username: created.username, role: created.role, verificationEmailSent },
      terminalId: req.terminalId,
    });

    res.status(201).json({ user: created, verificationEmailSent });
  } catch (err: any) {
    if (err?.code === '23505') {
      const msg = String(err?.constraint || '').includes('email')
        ? 'Email address is already in use'
        : 'Username already exists';
      res.status(409).json({ error: msg });
      return;
    }
    next(err);
  }
});

const updateUserSchema = z.object({
  full_name: z.string().trim().min(2).max(120).optional(),
  email: z.string().trim().email().optional().or(z.literal('')).nullable(),
  password: z.string().min(6).max(128).optional(),
  role: z.enum(['ADMIN', 'MANAGER', 'CASHIER']).optional(),
  is_active: z.boolean().optional(),
  can_manage_products: z.boolean().optional(),
  can_manage_inventory: z.boolean().optional(),
  can_authorize_discounts: z.boolean().optional(),
  can_manage_recipes: z.boolean().optional(),
  can_manage_suppliers_purchases: z.boolean().optional(),
  can_manage_shifts: z.boolean().optional(),
});

// Only ADMIN can edit users, assign roles, activate/deactivate
usersRouter.patch('/:id', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid update payload', details: parsed.error.flatten() });
      return;
    }

    const targetIdCheck = z.string().uuid().safeParse(req.params.id);
    if (!targetIdCheck.success) {
      res.status(400).json({ error: 'Invalid user ID' });
      return;
    }
    const targetId = targetIdCheck.data;
    const data = parsed.data;

    if (targetId === req.user!.id && data.is_active === false) {
      res.status(400).json({ error: 'You cannot deactivate your own account' });
      return;
    }

    if (targetId === req.user!.id && data.role && data.role !== 'ADMIN') {
      res.status(400).json({ error: 'You cannot demote your own administrator role' });
      return;
    }

    const existingRes = await getDb().query('SELECT * FROM users WHERE id = $1', [targetId]);
    const existing = existingRes.rows[0];
    if (!existing) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const nextRole = data.role ?? existing.role;
    const nextPasswordHash = data.password ? await hashPassword(data.password) : existing.password_hash;
    const passwordChanged = Boolean(data.password);
    const nextIsActive = data.is_active ?? Boolean(existing.is_active);

    const canManageProducts =
      nextRole === 'ADMIN'
        ? true
        : nextRole === 'CASHIER'
        ? false
        : (data.can_manage_products ?? existing.can_manage_products);
    const canManageInventory =
      nextRole === 'ADMIN'
        ? true
        : nextRole === 'CASHIER'
        ? false
        : (data.can_manage_inventory ?? existing.can_manage_inventory);
    const canAuthorizeDiscounts =
      nextRole === 'ADMIN'
        ? true
        : nextRole === 'CASHIER'
        ? false
        : (data.can_authorize_discounts ?? existing.can_authorize_discounts);
    const canManageRecipes =
      nextRole === 'ADMIN'
        ? true
        : nextRole === 'CASHIER'
        ? false
        : (data.can_manage_recipes ?? existing.can_manage_recipes);
    const canManageSuppliers =
      nextRole === 'ADMIN'
        ? true
        : nextRole === 'CASHIER'
        ? false
        : (data.can_manage_suppliers_purchases ?? existing.can_manage_suppliers_purchases);
    const canManageShifts =
      nextRole === 'ADMIN'
        ? true
        : nextRole === 'CASHIER'
        ? false
        : (data.can_manage_shifts ?? existing.can_manage_shifts);

    const nextEmail = data.email === undefined ? existing.email : data.email || null;
    const emailChanged = (nextEmail || null) !== (existing.email || null);
    const nextEmailVerified = emailChanged ? false : Boolean(existing.email_verified);
    const nextEmailVerifiedAt = emailChanged ? null : (existing.email_verified_at ?? null);

    if (nextRole === 'ADMIN' && existing.role !== 'ADMIN' && (!nextEmail || !nextEmailVerified)) {
      res.status(400).json({
        error: 'A verified email address is required before promoting an account to ADMIN.',
      });
      return;
    }

    const shouldBumpTokenVersion =
      passwordChanged ||
      emailChanged ||
      nextRole !== existing.role ||
      Boolean(canManageProducts) !== Boolean(existing.can_manage_products) ||
      Boolean(canManageInventory) !== Boolean(existing.can_manage_inventory) ||
      Boolean(canAuthorizeDiscounts) !== Boolean(existing.can_authorize_discounts) ||
      Boolean(canManageRecipes) !== Boolean(existing.can_manage_recipes) ||
      Boolean(canManageSuppliers) !== Boolean(existing.can_manage_suppliers_purchases) ||
      Boolean(canManageShifts) !== Boolean(existing.can_manage_shifts) ||
      nextIsActive !== Boolean(existing.is_active);

    const updatedRes = await getDb().query(
      `UPDATE users SET
        full_name = $1,
        email = $2,
        email_verified = $14,
        email_verified_at = $15,
        password_hash = $3,
        token_version = CASE WHEN $13::boolean THEN COALESCE(token_version, 1) + 1 ELSE COALESCE(token_version, 1) END,
        role = $4,
        is_active = $5,
        can_manage_products = $6,
        can_manage_inventory = $7,
        can_authorize_discounts = $8,
        can_manage_recipes = $9,
        can_manage_suppliers_purchases = $10,
        can_manage_shifts = $11,
        updated_at = NOW()
       WHERE id = $12
       RETURNING id, username, full_name, email, email_verified, role, is_active,
                 can_manage_products, can_manage_inventory, can_authorize_discounts,
                 can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts, updated_at`,
      [
        data.full_name ?? existing.full_name,
        nextEmail,
        nextPasswordHash,
        nextRole,
        data.is_active ?? existing.is_active,
        canManageProducts,
        canManageInventory,
        canAuthorizeDiscounts,
        canManageRecipes,
        canManageSuppliers,
        canManageShifts,
        targetId,
        shouldBumpTokenVersion,
        nextEmailVerified,
        nextEmailVerifiedAt,
      ]
    );

    await recordAudit({
      actorId: req.user!.id,
      action: passwordChanged ? 'ADMIN_PASSWORD_CHANGED' : 'USER_UPDATED',
      entityType: 'user',
      entityId: targetId,
      details: { role: nextRole, is_active: data.is_active ?? existing.is_active, password_changed: passwordChanged },
      terminalId: req.terminalId,
    });

    if (passwordChanged && updatedRes.rows[0].email && updatedRes.rows[0].email_verified) {
      await sendTransactionalEmail({
        to: updatedRes.rows[0].email,
        subject: 'Password Changed - Ice Cream Shop Kilifi POS',
        text: `Hello ${updatedRes.rows[0].full_name},\n\nAn administrator changed your Ice Cream Shop Kilifi POS password. Any active sessions have been signed out.\n`,
        html: `<p>Hello ${escapeHtml(updatedRes.rows[0].full_name)},</p><p>An administrator changed your Ice Cream Shop Kilifi POS password. Any active sessions have been signed out.</p>`,
      }).catch(() => {});
    }

    res.json({ user: updatedRes.rows[0] });
  } catch (err: any) {
    if (err?.code === '23505') {
      res.status(409).json({ error: 'Email address is already in use' });
      return;
    }
    next(err);
  }
});

const adminChangePasswordSchema = z.object({
  newPassword: z.string().min(8).max(128),
  confirm: z.literal(true),
});

usersRouter.post('/:id/change-password', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const parsed = adminChangePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Password (min 8 characters) and explicit confirmation are required.' });
      return;
    }

    const targetIdCheck = z.string().uuid().safeParse(req.params.id);
    if (!targetIdCheck.success) {
      res.status(400).json({ error: 'Invalid user ID' });
      return;
    }
    const targetId = targetIdCheck.data;
    const existingRes = await getDb().query<{
      id: string;
      username: string;
      full_name: string;
      email: string | null;
      email_verified: boolean;
    }>('SELECT id, username, full_name, email, email_verified FROM users WHERE id = $1', [targetId]);
    const target = existingRes.rows[0];
    if (!target) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const nextHash = await hashPassword(parsed.data.newPassword);
    await getDb().query(
      `UPDATE users
       SET password_hash = $1,
           token_version = COALESCE(token_version, 1) + 1,
           updated_at = NOW()
       WHERE id = $2`,
      [nextHash, targetId]
    );

    await recordAudit({
      actorId: req.user!.id,
      action: 'ADMIN_PASSWORD_CHANGED',
      entityType: 'user',
      entityId: targetId,
      details: { username: target.username, sessions_invalidated: true },
      terminalId: req.terminalId,
    });

    let notified = false;
    if (target.email && target.email_verified) {
      const resEmail = await sendTransactionalEmail({
        to: target.email,
        subject: 'Password Changed - Ice Cream Shop Kilifi POS',
        text: `Hello ${target.full_name},\n\nAn administrator changed your Ice Cream Shop Kilifi POS password. Any active sessions have been signed out.\n`,
        html: `<p>Hello ${escapeHtml(target.full_name)},</p><p>An administrator changed your Ice Cream Shop Kilifi POS password. Any active sessions have been signed out.</p>`,
      }).catch(() => ({ delivered: false }));
      notified = resEmail.delivered;
    }

    res.json({
      message: 'Password updated and active sessions invalidated.',
      notified,
    });
  } catch (err) {
    next(err);
  }
});

const deleteUserSchema = z.object({
  reason: z.string().trim().min(3, 'Deletion reason (at least 3 characters) is required').max(300),
});

usersRouter.delete('/:id', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const idCheck = z.string().uuid().safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid user ID' });
      return;
    }
    const parsed = deleteUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'A deletion reason (at least 3 characters) is required' });
      return;
    }

    const targetId = idCheck.data;
    if (targetId === req.user!.id) {
      res.status(400).json({ error: 'You cannot delete your own currently logged-in administrator account.' });
      return;
    }

    const reason = parsed.data.reason;
    const outcome = await getDb().transaction(async (tx) => {
      const userRes = await tx.query<{
        id: string;
        username: string;
        full_name: string;
        email: string | null;
        role: string;
        is_active: boolean;
      }>(
        'SELECT id, username, full_name, email, role, is_active FROM users WHERE id = $1 FOR UPDATE',
        [targetId]
      );
      const target = userRes.rows[0];
      if (!target) {
        return { status: 404 as const, error: 'User not found' };
      }

      if (target.role === 'ADMIN' && target.is_active) {
        const otherAdminsRes = await tx.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM users WHERE role = 'ADMIN' AND is_active = TRUE AND id != $1`,
          [targetId]
        );
        if ((otherAdminsRes.rows[0]?.c ?? 0) < 1) {
          return {
            status: 400 as const,
            error: 'Cannot delete the last active Administrator account.',
          };
        }
      }

      if (!target.is_active) {
        return { status: 409 as const, error: `User ${target.full_name} is already deactivated/deleted.` };
      }

      await tx.query(
        `UPDATE users
         SET is_active = FALSE,
             token_version = COALESCE(token_version, 1) + 1,
             deleted_at = NOW(),
             deleted_by = $1,
             delete_reason = $2,
             updated_at = NOW()
         WHERE id = $3`,
        [req.user!.id, reason, targetId]
      );
      await recordAudit(
        {
          actorId: req.user!.id,
          action: 'USER_DEACTIVATED',
          entityType: 'user',
          entityId: targetId,
          details: {
            username: target.username,
            full_name: target.full_name,
            role: target.role,
            reason,
            mode: 'SOFT_DELETE',
            sessions_invalidated: true,
          },
          terminalId: req.terminalId,
        },
        tx
      );
      return {
        status: 200 as const,
        action: 'DEACTIVATED',
        message: `User ${target.full_name} has been deactivated with all active sessions invalidated and historical records preserved.`,
      };
    });

    if (outcome.status !== 200) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }
    res.json({ action: outcome.action, message: outcome.message });
  } catch (err) {
    next(err);
  }
});
