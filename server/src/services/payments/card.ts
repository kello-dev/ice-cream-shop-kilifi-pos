import { env } from '../../config/env.js';

export interface CardPaymentInitRequest {
  amount: number;
  currency: string;
  reference: string;
  description: string;
}

export interface CardPaymentInitResult {
  configured: boolean;
  provider: string;
  status: 'PENDING';
  providerReference?: string;
  message: string;
}

export function isCardProviderConfigured(): boolean {
  return Boolean(env.card.apiKey && env.card.apiSecret);
}

export async function initiateCardPayment(req: CardPaymentInitRequest): Promise<CardPaymentInitResult> {
  if (!isCardProviderConfigured()) {
    return {
      configured: false,
      provider: env.card.providerName,
      status: 'PENDING',
      message: `Card provider (${env.card.providerName}) is not configured. Payment recorded as PENDING awaiting terminal/provider verification.`,
    };
  }

  // Integration hook for live card provider (e.g., Pesapal / Paystack / Flutterwave).
  // Never marks an unverified electronic payment as PAID.
  return {
    configured: true,
    provider: env.card.providerName,
    status: 'PENDING',
    providerReference: req.reference,
    message: 'Card payment initiated. Awaiting provider webhook or verified POS terminal confirmation.',
  };
}
