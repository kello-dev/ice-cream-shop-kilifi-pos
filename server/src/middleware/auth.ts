import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { getDb } from '../db/pool.js';

export type UserRole = 'ADMIN' | 'MANAGER' | 'CASHIER';

export interface AuthenticatedUser {
  id: string;
  username: string;
  full_name: string;
  email: string | null;
  email_verified: boolean;
  token_version: number;
  role: UserRole;
  is_active: boolean;
  can_manage_products: boolean;
  can_manage_inventory: boolean;
  can_authorize_discounts: boolean;
  can_manage_recipes: boolean;
  can_manage_suppliers_purchases: boolean;
  can_manage_shifts: boolean;
}

export interface AuthenticatedDevice {
  deviceId: string;
  deviceName: string;
  terminalCode: string;
  isActive: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      device?: AuthenticatedDevice;
      terminalId?: string;
    }
  }
}

export function signAuthToken(user: { id: string; role: UserRole; token_version?: number }): string {
  return jwt.sign({ sub: user.id, role: user.role, tv: user.token_version ?? 1 }, env.jwtSecret, {
    expiresIn: env.jwtExpiresIn as jwt.SignOptions['expiresIn'],
  });
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const token = authHeader.slice(7).trim();
    const payload = jwt.verify(token, env.jwtSecret, { algorithms: ['HS256'] }) as {
      sub?: string;
      tv?: number;
    };
    if (!payload.sub || typeof payload.tv !== 'number' || !Number.isFinite(payload.tv)) {
      res.status(401).json({ error: 'Invalid authentication token' });
      return;
    }

    const result = await getDb().query<AuthenticatedUser>(
      `SELECT id, username, full_name, email, email_verified, COALESCE(token_version, 1) AS token_version, role, is_active,
              can_manage_products, can_manage_inventory, can_authorize_discounts,
              can_manage_recipes, can_manage_suppliers_purchases, can_manage_shifts
       FROM users WHERE id = $1`,
      [payload.sub]
    );

    const user = result.rows[0];
    if (!user || !user.is_active) {
      res.status(401).json({ error: 'Account is inactive or not found' });
      return;
    }

    if (Number(payload.tv) !== Number(user.token_version)) {
      res.status(401).json({ error: 'Session invalidated. Please sign in again.' });
      return;
    }

    const isVerificationBypassRoute =
      req.baseUrl === '/api/auth' &&
      (req.path === '/me' || req.path === '/resend-verification' || req.path === '/register-email');
    if (user.role === 'ADMIN' && user.email && !user.email_verified && !isVerificationBypassRoute) {
      res.status(403).json({
        error: 'Administrator email verification is required before accessing protected functions.',
        code: 'EMAIL_VERIFICATION_REQUIRED',
      });
      return;
    }

    req.user = user;
    const headerTerminal = req.headers['x-terminal-id'];
    if (typeof headerTerminal === 'string' && headerTerminal.trim()) {
      req.terminalId = headerTerminal.trim().slice(0, 64);
    }
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired authentication token' });
  }
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ error: `Access denied. Required role: ${roles.join(' or ')}` });
      return;
    }
    next();
  };
}

export type PermissionKey =
  | 'can_manage_products'
  | 'can_manage_inventory'
  | 'can_authorize_discounts'
  | 'can_manage_recipes'
  | 'can_manage_suppliers_purchases'
  | 'can_manage_shifts';

export function requirePermission(permission: PermissionKey) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (req.user.role === 'ADMIN' || req.user[permission]) {
      next();
      return;
    }
    res.status(403).json({ error: `Missing required permission: ${permission}` });
  };
}
