import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { DbExecutor } from '../db/pool.js';

export type DiscountTargetType = 'SALE' | 'ORDER';

export interface DiscountAuthClaims {
  jti: string;
  purpose: 'discount_auth';
  targetType: DiscountTargetType;
  clientTxId: string | null;
  orderId: string | null;
  authorizerId: string;
  cashierId: string;
  maxDiscountAmount: number;
  iat?: number;
  exp?: number;
}

export const DISCOUNT_AUTH_TTL_SECONDS = 15 * 60;

function getDiscountSigningKey(): Buffer {
  return crypto.createHmac('sha256', env.jwtSecret).update('discount-authorization-v1').digest();
}

export function signDiscountAuthToken(claims: Omit<DiscountAuthClaims, 'purpose' | 'iat' | 'exp'>): string {
  const payload: DiscountAuthClaims = {
    ...claims,
    purpose: 'discount_auth',
    maxDiscountAmount: Number(Number(claims.maxDiscountAmount).toFixed(2)),
  };
  return jwt.sign(payload, getDiscountSigningKey(), {
    algorithm: 'HS256',
    expiresIn: DISCOUNT_AUTH_TTL_SECONDS,
  });
}

export function verifyDiscountAuthToken(token: string): DiscountAuthClaims | null {
  try {
    const decoded = jwt.verify(token, getDiscountSigningKey(), {
      algorithms: ['HS256'],
    }) as Partial<DiscountAuthClaims>;
    if (
      !decoded ||
      decoded.purpose !== 'discount_auth' ||
      !decoded.jti ||
      (decoded.targetType !== 'SALE' && decoded.targetType !== 'ORDER') ||
      !decoded.authorizerId ||
      !decoded.cashierId ||
      typeof decoded.maxDiscountAmount !== 'number' ||
      !Number.isFinite(decoded.maxDiscountAmount) ||
      decoded.maxDiscountAmount <= 0
    ) {
      return null;
    }
    if (decoded.targetType === 'SALE' && (!decoded.clientTxId || decoded.orderId)) {
      return null;
    }
    if (decoded.targetType === 'ORDER' && (decoded.clientTxId || !decoded.orderId)) {
      return null;
    }
    return {
      jti: decoded.jti,
      purpose: 'discount_auth',
      targetType: decoded.targetType,
      clientTxId: decoded.clientTxId ?? null,
      orderId: decoded.orderId ?? null,
      authorizerId: decoded.authorizerId,
      cashierId: decoded.cashierId,
      maxDiscountAmount: Number(decoded.maxDiscountAmount.toFixed(2)),
      iat: decoded.iat,
      exp: decoded.exp,
    };
  } catch {
    return null;
  }
}

export async function isAuthorizerActiveAndPrivileged(
  db: DbExecutor,
  authorizerId: string
): Promise<boolean> {
  const res = await db.query<{
    id: string;
    role: string;
    is_active: boolean;
    can_authorize_discounts: boolean;
  }>(
    `SELECT id, role, is_active, can_authorize_discounts
     FROM users
     WHERE id = $1`,
    [authorizerId]
  );
  const row = res.rows[0];
  if (!row || !row.is_active) return false;
  return row.role === 'ADMIN' || Boolean(row.can_authorize_discounts);
}

export interface CanonicalSaleHashInput {
  terminalId: string;
  openOrderId?: string | null;
  discountAmount?: number;
  discountReason?: string | null;
  items: Array<{
    productId: string;
    flavourId?: string | null;
    hasToppings?: boolean;
    quantity: number;
  }>;
  paymentLegs: Array<{
    method: string;
    amount: number;
    mpesaMode?: string | null;
    inHousePerson?: string | null;
    inHouseStatus?: string | null;
  }>;
  splitAllocations?: Array<{
    splitMode: string;
    customerLabel: string;
    allocatedAmount: number;
    paymentLegIndex?: number;
  }>;
}

export function computeSalePayloadHash(input: CanonicalSaleHashInput): string {
  const normalized = {
    terminalId: input.terminalId.trim(),
    openOrderId: input.openOrderId ?? null,
    discountAmount: Number(Number(input.discountAmount || 0).toFixed(2)),
    discountReason: input.discountReason?.trim() || null,
    items: [...input.items]
      .map((i) => ({
        productId: i.productId,
        flavourId: i.flavourId ?? null,
        hasToppings: Boolean(i.hasToppings),
        quantity: Number(i.quantity),
      }))
      .sort((a, b) =>
        `${a.productId}:${a.flavourId ?? ''}:${a.hasToppings}:${a.quantity}`.localeCompare(
          `${b.productId}:${b.flavourId ?? ''}:${b.hasToppings}:${b.quantity}`
        )
      ),
    paymentLegs: [...input.paymentLegs]
      .map((p) => ({
        method: p.method,
        amount: Number(Number(p.amount || 0).toFixed(2)),
        mpesaMode: p.mpesaMode ?? null,
        inHousePerson: p.inHousePerson?.trim() || null,
        inHouseStatus: p.inHouseStatus ?? null,
      }))
      .sort((a, b) =>
        `${a.method}:${a.amount}:${a.mpesaMode ?? ''}:${a.inHousePerson ?? ''}`.localeCompare(
          `${b.method}:${b.amount}:${b.mpesaMode ?? ''}:${b.inHousePerson ?? ''}`
        )
      ),
    splitAllocations: (input.splitAllocations || [])
      .map((a) => ({
        splitMode: a.splitMode,
        customerLabel: a.customerLabel.trim(),
        allocatedAmount: Number(Number(a.allocatedAmount).toFixed(2)),
        paymentLegIndex: a.paymentLegIndex ?? null,
      }))
      .sort((a, b) =>
        `${a.splitMode}:${a.customerLabel}:${a.allocatedAmount}`.localeCompare(
          `${b.splitMode}:${b.customerLabel}:${b.allocatedAmount}`
        )
      ),
  };

  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export function verifyLegacySalePayloadMatch(
  existingSale: {
    terminal_id: string;
    discount_amount: string | number;
  },
  existingItems: Array<{
    product_id: string;
    flavour_id: string | null;
    has_toppings: boolean;
    quantity: number;
  }>,
  existingPayments: Array<{
    method: string;
    amount: string | number;
  }>,
  incoming: CanonicalSaleHashInput
): boolean {
  if (existingSale.terminal_id !== incoming.terminalId.trim()) return false;
  if (
    Math.abs(Number(existingSale.discount_amount || 0) - Number(incoming.discountAmount || 0)) > 0.01
  ) {
    return false;
  }

  const normStoredItems = [...existingItems]
    .map((i) => `${i.product_id}:${i.flavour_id ?? ''}:${Boolean(i.has_toppings)}:${Number(i.quantity)}`)
    .sort();
  const normIncomingItems = [...incoming.items]
    .map((i) => `${i.productId}:${i.flavourId ?? ''}:${Boolean(i.hasToppings)}:${Number(i.quantity)}`)
    .sort();

  if (normStoredItems.length !== normIncomingItems.length) return false;
  for (let idx = 0; idx < normStoredItems.length; idx++) {
    if (normStoredItems[idx] !== normIncomingItems[idx]) return false;
  }

  const normStoredPayments = [...existingPayments]
    .map((p) => `${p.method}:${Number(p.amount).toFixed(2)}`)
    .sort();
  const isSingleAutoAmount =
    incoming.paymentLegs.length === 1 && Number(incoming.paymentLegs[0].amount || 0) === 0;
  if (isSingleAutoAmount) {
    if (normStoredPayments.length !== 1) return false;
    if (existingPayments[0].method !== incoming.paymentLegs[0].method) return false;
    return true;
  }
  const normIncomingPayments = [...incoming.paymentLegs]
    .map((p) => `${p.method}:${Number(p.amount).toFixed(2)}`)
    .sort();

  if (normStoredPayments.length !== normIncomingPayments.length) return false;
  for (let idx = 0; idx < normStoredPayments.length; idx++) {
    if (normStoredPayments[idx] !== normIncomingPayments[idx]) return false;
  }

  return true;
}
