import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { normalizeKenyanPhone } from '../../utils/phone.js';

export interface PaystackStkPushRequest {
  phoneNumber: string;
  amount: number;
  reference: string;
  email?: string;
}

export interface PaystackStkPushResult {
  configured: boolean;
  status: 'PENDING' | 'PAID' | 'FAILED';
  checkoutRequestId?: string;
  customerMessage?: string;
  error?: string;
  raw?: Record<string, any>;
}

/** Returns true when a Paystack secret key is configured. */
export function isPaystackConfigured(): boolean {
  return Boolean(env.paystack.secretKey);
}

/** Verifies the x-paystack-signature HMAC-SHA512 header against the raw request body. */
export function verifyPaystackSignature(
  rawBody: Buffer | string | undefined,
  signatureHeader: string | undefined
): boolean {
  if (!env.paystack.secretKey || !rawBody || !signatureHeader) {
    return false;
  }
  const expected = crypto
    .createHmac('sha512', env.paystack.secretKey)
    .update(rawBody)
    .digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(signatureHeader.trim().toLowerCase(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/** Initiates a Paystack Kenya M-Pesa STK Push via POST /charge. */
export async function initiatePaystackMpesaStkPush(
  req: PaystackStkPushRequest,
  fetchFn: typeof fetch = fetch
): Promise<PaystackStkPushResult> {
  const normalizedPhone = normalizeKenyanPhone(req.phoneNumber);

  if (!isPaystackConfigured()) {
    return {
      configured: false,
      status: 'PENDING',
      customerMessage:
        'Paystack secret key is not configured. Payment recorded as PENDING awaiting verification.',
    };
  }

  const res = await fetchFn('https://api.paystack.co/charge', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.paystack.secretKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      email: req.email || env.paystack.defaultCustomerEmail,
      amount: Math.round(req.amount * 100),
      currency: 'KES',
      reference: req.reference,
      mobile_money: {
        phone: `+${normalizedPhone}`,
        provider: 'mpesa',
      },
    }),
  });

  const body = (await res.json()) as Record<string, any>;
  if (!res.ok || body.status !== true) {
    return {
      configured: true,
      status: 'FAILED',
      error: body.message || body.data?.message || 'Paystack M-Pesa STK push initiation failed',
      raw: body,
    };
  }

  const data = body.data || {};
  const status = data.status === 'success' ? 'PAID' : 'PENDING';
  return {
    configured: true,
    status,
    checkoutRequestId: String(data.reference || req.reference),
    customerMessage:
      data.display_text || body.message || 'Check your phone to enter your M-Pesa PIN',
    raw: body,
  };
}

/** Verifies a Paystack transaction status by reference via GET /transaction/verify/:reference. */
export async function verifyPaystackTransaction(
  reference: string,
  fetchFn: typeof fetch = fetch
): Promise<{
  ok: boolean;
  status: string;
  amountKes: number;
  currency: string;
  reference: string;
  gatewayResponse?: string;
  raw?: Record<string, any>;
}> {
  if (!isPaystackConfigured()) {
    throw new Error('Paystack secret key is not configured');
  }
  const res = await fetchFn(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    {
      headers: {
        Authorization: `Bearer ${env.paystack.secretKey}`,
      },
    }
  );
  const body = (await res.json()) as Record<string, any>;
  if (!res.ok || body.status !== true) {
    throw new Error(body.message || `Paystack verification failed (${res.status})`);
  }
  const data = body.data || {};
  return {
    ok: true,
    status: String(data.status || ''),
    amountKes: Number(data.amount || 0) / 100,
    currency: String(data.currency || ''),
    reference: String(data.reference || reference),
    gatewayResponse: data.gateway_response ? String(data.gateway_response) : undefined,
    raw: body,
  };
}
