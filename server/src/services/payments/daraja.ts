import { env } from '../../config/env.js';
import { normalizeKenyanPhone } from '../../utils/phone.js';

export interface DarajaStkPushRequest {
  phoneNumber: string;
  amount: number;
  accountReference: string;
  transactionDesc: string;
}

export interface DarajaStkPushResult {
  configured: boolean;
  status: 'PENDING' | 'FAILED';
  checkoutRequestId?: string;
  merchantRequestId?: string;
  customerMessage?: string;
  error?: string;
}

export function isDarajaConfigured(): boolean {
  return Boolean(
    env.daraja.consumerKey &&
      env.daraja.consumerSecret &&
      env.daraja.paybillNumber &&
      env.daraja.passkey &&
      env.daraja.callbackUrl
  );
}

function getDarajaBaseUrl(): string {
  return env.daraja.env === 'production'
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';
}

function appendWebhookToken(url: string): string {
  if (!env.daraja.webhookToken || !url) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}token=${encodeURIComponent(env.daraja.webhookToken)}`;
}

async function fetchDarajaAccessToken(fetchFn: typeof fetch): Promise<string> {
  const auth = Buffer.from(`${env.daraja.consumerKey}:${env.daraja.consumerSecret}`).toString('base64');
  const tokenRes = await fetchFn(
    `${getDarajaBaseUrl()}/oauth/v1/generate?grant_type=client_credentials`,
    { headers: { Authorization: `Basic ${auth}` } }
  );

  if (!tokenRes.ok) {
    throw new Error(`Daraja OAuth failed with status ${tokenRes.status}`);
  }

  const tokenData = (await tokenRes.json()) as { access_token: string };
  return tokenData.access_token;
}

export async function initiateDarajaStkPush(
  req: DarajaStkPushRequest,
  fetchFn: typeof fetch = fetch
): Promise<DarajaStkPushResult> {
  const normalizedPhone = normalizeKenyanPhone(req.phoneNumber);

  if (!isDarajaConfigured()) {
    return {
      configured: false,
      status: 'PENDING',
      customerMessage:
        'Safaricom Daraja credentials are not configured. Payment recorded as PENDING awaiting verification.',
    };
  }

  const accessToken = await fetchDarajaAccessToken(fetchFn);
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, '')
    .slice(0, 14);
  const password = Buffer.from(
    `${env.daraja.paybillNumber}${env.daraja.passkey}${timestamp}`
  ).toString('base64');

  const stkRes = await fetchFn(`${getDarajaBaseUrl()}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      BusinessShortCode: env.daraja.paybillNumber,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerPayBillOnline',
      Amount: Math.round(req.amount),
      PartyA: normalizedPhone,
      PartyB: env.daraja.paybillNumber,
      PhoneNumber: normalizedPhone,
      CallBackURL: appendWebhookToken(env.daraja.callbackUrl),
      AccountReference: req.accountReference.slice(0, 12),
      TransactionDesc: req.transactionDesc.slice(0, 13),
    }),
  });

  const stkBody = (await stkRes.json()) as Record<string, any>;
  if (!stkRes.ok || stkBody.ResponseCode !== '0') {
    return {
      configured: true,
      status: 'FAILED',
      error: stkBody.errorMessage || stkBody.ResponseDescription || 'Daraja STK push initiation failed',
    };
  }

  return {
    configured: true,
    status: 'PENDING',
    checkoutRequestId: stkBody.CheckoutRequestID,
    merchantRequestId: stkBody.MerchantRequestID,
    customerMessage: stkBody.CustomerMessage,
  };
}

export async function registerDarajaC2bUrls(fetchFn: typeof fetch = fetch) {
  if (
    !env.daraja.consumerKey ||
    !env.daraja.consumerSecret ||
    !env.daraja.paybillNumber ||
    !env.daraja.c2bConfirmationUrl ||
    !env.daraja.c2bValidationUrl
  ) {
    throw new Error('Missing Daraja C2B configuration variables');
  }

  const accessToken = await fetchDarajaAccessToken(fetchFn);
  const res = await fetchFn(`${getDarajaBaseUrl()}/mpesa/c2b/v1/registerurl`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ShortCode: env.daraja.paybillNumber,
      ResponseType: 'Completed',
      ConfirmationURL: appendWebhookToken(env.daraja.c2bConfirmationUrl),
      ValidationURL: appendWebhookToken(env.daraja.c2bValidationUrl),
    }),
  });

  const data = (await res.json()) as Record<string, any>;
  if (!res.ok) {
    throw new Error(data.errorMessage || 'Failed to register C2B URLs');
  }
  return data;
}
