import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { isAcceptanceNetworkRestricted } from '../security/acceptanceNetworkPolicy.js';

export interface OutboundEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
  meta?: {
    purpose: 'EMAIL_VERIFICATION' | 'PASSWORD_RESET';
    rawToken?: string;
  };
}

export type EmailSenderHook = (mail: OutboundEmail) => Promise<void>;

let testEmailHook: EmailSenderHook | null = null;

/** Test-only hook to intercept outbound verification/reset emails without exposing tokens via HTTP. */
export function setTestEmailHook(hook: EmailSenderHook | null): void {
  testEmailHook = hook;
}

export function generateSecureEmailToken(): { rawToken: string; tokenHash: string } {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashEmailToken(rawToken);
  return { rawToken, tokenHash };
}

export function hashEmailToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function isEmailDeliveryConfigured(): boolean {
  if (env.email.provider === 'disabled') return false;
  return Boolean(env.email.resendApiKey);
}

export async function sendTransactionalEmail(mail: OutboundEmail): Promise<{ delivered: boolean }> {
  if (testEmailHook) {
    await testEmailHook(mail);
    return { delivered: true };
  }

  if (isAcceptanceNetworkRestricted()) {
    return { delivered: false };
  }

  if (env.email.provider !== 'disabled' && env.email.resendApiKey) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.email.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.email.from,
        to: [mail.to],
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error(`Email delivery failed with status ${res.status}`);
      return { delivered: false };
    }
    return { delivered: true };
  }

  console.warn(
    `Email delivery not configured (EMAIL_PROVIDER=${env.email.provider}). Skipped ${mail.meta?.purpose ?? 'EMAIL'} dispatch.`
  );
  return { delivered: false };
}
