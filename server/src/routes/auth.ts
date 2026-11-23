import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/pool.js';
import { requireAuth, signAuthToken, UserRole } from '../middleware/auth.js';
import { verifyPassword } from '../utils/password.js';
import { recordAudit } from '../utils/audit.js';

export const authRouter = Router();

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1),
  terminalId: z.string().trim().max(64).optional(),
  terminalName: z.string().trim().max(100).optional(),
});

authRouter.post('/login', async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Username and password are required' });
      return;
    }

    const { username, password, terminalId, terminalName } = parsed.data;
    const result = await getDb().query<{
      id: string;
      username: string;
      full_name: string;
      email: string | null;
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
      `SELECT id, username, full_name, email, password_hash, role, is_active,
              can_manage_products, can_manage_inventory, can_authorize_discounts,
              can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts
       FROM users WHERE LOWER(username) = LOWER($1)`,
      [username]
    );

    const user = result.rows[0];
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }

    if (!user.is_active) {
      res.status(403).json({ error: 'Account is deactivated. Contact an administrator.' });
      return;
    }

    if (terminalId) {
      await getDb().query(
        `INSERT INTO terminals (terminal_code, name, last_seen_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (terminal_code) DO UPDATE SET last_seen_at = NOW()`,
        [terminalId, terminalName || `Terminal ${terminalId}`]
      );
    }

    const token = signAuthToken({ id: user.id, role: user.role });

    await recordAudit({
      actorId: user.id,
      action: 'USER_LOGIN',
      entityType: 'user',
      entityId: user.id,
      terminalId: terminalId ?? null,
    });

    const { password_hash: _, ...safeUser } = user;
    res.json({ token, user: safeUser });
  } catch (err) {
    next(err);
  }
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

const authorizeDiscountSchema = z.object({
  username: z.string().trim().min(1),
  password: z.string().min(1),
});

authRouter.post('/authorize-discount', requireAuth, async (req, res, next) => {
  try {
    const parsed = authorizeDiscountSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Authorizer credentials are required' });
      return;
    }

    const { username, password } = parsed.data;
    const result = await getDb().query<{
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
      res.status(401).json({ error: 'Invalid authorizer credentials' });
      return;
    }

    if (authorizer.role !== 'ADMIN' && !authorizer.can_authorize_discounts) {
      res.status(403).json({ error: 'User is not authorized to approve discounts' });
      return;
    }

    res.json({
      authorizedBy: {
        id: authorizer.id,
        username: authorizer.username,
        full_name: authorizer.full_name,
        role: authorizer.role,
      },
    });
  } catch (err) {
    next(err);
  }
});
