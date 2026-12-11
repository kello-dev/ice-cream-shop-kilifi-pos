import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { UserRole } from '../middleware/auth.js';

export interface OfflineStaffAuthClaims {
  purpose: 'offline_staff_auth';
  sub: string;
  deviceId: string;
  role: UserRole;
  tokenVersion: number;
  jti: string;
  iat?: number;
  exp?: number;
}

function getOfflineStaffSigningKey(): Buffer {
  return crypto.createHmac('sha256', env.jwtSecret).update('offline-staff-auth-v1').digest();
}

export function signOfflineStaffAuthToken(params: {
  userId: string;
  deviceId: string;
  role: UserRole;
  tokenVersion: number;
  expiresAt: Date;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = Math.max(nowSec + 60, Math.floor(params.expiresAt.getTime() / 1000));
  const payload: OfflineStaffAuthClaims = {
    purpose: 'offline_staff_auth',
    sub: params.userId,
    deviceId: params.deviceId,
    role: params.role,
    tokenVersion: Number(params.tokenVersion ?? 1),
    jti: crypto.randomUUID(),
    exp: expSec,
  };
  return jwt.sign(payload, getOfflineStaffSigningKey(), {
    algorithm: 'HS256',
  });
}

export function verifyOfflineStaffAuthToken(
  token: string,
  expectedDeviceId: string
): OfflineStaffAuthClaims | null {
  try {
    const decoded = jwt.verify(token, getOfflineStaffSigningKey(), {
      algorithms: ['HS256'],
    }) as Partial<OfflineStaffAuthClaims>;

    if (
      !decoded ||
      decoded.purpose !== 'offline_staff_auth' ||
      typeof decoded.sub !== 'string' ||
      !decoded.sub ||
      typeof decoded.deviceId !== 'string' ||
      decoded.deviceId !== expectedDeviceId ||
      (decoded.role !== 'ADMIN' && decoded.role !== 'MANAGER' && decoded.role !== 'CASHIER') ||
      typeof decoded.tokenVersion !== 'number' ||
      !Number.isFinite(decoded.tokenVersion) ||
      typeof decoded.jti !== 'string' ||
      !decoded.jti
    ) {
      return null;
    }

    return {
      purpose: 'offline_staff_auth',
      sub: decoded.sub,
      deviceId: decoded.deviceId,
      role: decoded.role,
      tokenVersion: decoded.tokenVersion,
      jti: decoded.jti,
      iat: decoded.iat,
      exp: decoded.exp,
    };
  } catch {
    return null;
  }
}
