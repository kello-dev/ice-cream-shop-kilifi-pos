/**
 * Validates and normalizes Kenyan mobile numbers to Safaricom Daraja format (2547XXXXXXXX or 2541XXXXXXXX).
 * Throws a validation Error on malformed, null, or empty inputs.
 */
export function normalizeKenyanPhone(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error(
      'Invalid Kenyan M-Pesa phone number. Use 07XXXXXXXX, 01XXXXXXXX, or 2547XXXXXXXX.'
    );
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(
      'Invalid Kenyan M-Pesa phone number. Use 07XXXXXXXX, 01XXXXXXXX, or 2547XXXXXXXX.'
    );
  }

  const cleaned = trimmed.replace(/[\s\-()]/g, '');

  let normalized = '';
  if (/^\+254(7|1)\d{8}$/.test(cleaned)) {
    normalized = cleaned.slice(1);
  } else if (/^254(7|1)\d{8}$/.test(cleaned)) {
    normalized = cleaned;
  } else if (/^0(7|1)\d{8}$/.test(cleaned)) {
    normalized = `254${cleaned.slice(1)}`;
  } else if (/^(7|1)\d{8}$/.test(cleaned)) {
    normalized = `254${cleaned}`;
  } else {
    throw new Error(
      'Invalid Kenyan M-Pesa phone number. Use 07XXXXXXXX, 01XXXXXXXX, or 2547XXXXXXXX.'
    );
  }

  return normalized;
}
